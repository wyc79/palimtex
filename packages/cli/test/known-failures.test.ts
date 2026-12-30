/**
 * Known failures, replayed the way they were reported: through the `palimtex` CLI on a
 * project shaped like the one they came from (tests/fixtures/two-doc-paper), each with
 * variations of the original conditions. Catalog: docs/known-failures.md.
 */
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PDFDocument } from 'pdf-lib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type Anchor,
  acceptAndSettle,
  acceptRevisions,
  amendPendingRevision,
  anchorPdfSelectionToSource,
  captureSourceSnapshot,
  createComment,
  editComment,
  formatProjectLayout,
  initProject,
  localRenderStamp,
  makeOp,
  projectLayout,
  proposeRevisions,
  publishPdfBuild,
  readCurrentState,
  readEvents,
  recordPdfCommentDocuments,
  rejectAndInstruct,
  noteRevision,
  rejectRevision,
  renderPdfAsync,
  replyComment,
  requestAgent,
  resolveComment,
  stageAsset,
  takeBackFromAgent,
  sha256,
  systemTimeZone,
  transact,
  untrackedPdfRecordOf,
} from '@palimtex/core';
import {
  asMadeBy01,
  atComputer,
  damageLine,
  filesOfComputers,
  ownFile,
  writeAs01,
} from '../../core/test/support/history.js';
import { full, plain, plainIds } from '../../core/test/support/numbers.js';
import { MOVES, WAYS, movedPaper } from '../../webview-doc/test/support/moves.js';
import { FILE, Suggesting } from '../../webview-doc/test/support/suggesting.js';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const CLI_BIN = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const FIXTURE = fileURLToPath(new URL('../../../tests/fixtures/two-doc-paper', import.meta.url));
const MAIN = 'src/article.tex';
const SUPP = 'src/supplement.tex';
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

interface CliResult {
  status: number;
  json: { ok: boolean; data?: unknown; error?: { code: string; message: string } };
}

function cli(dir: string, ...args: string[]): CliResult {
  const res = spawnSync(process.execPath, [CLI_BIN, '--project', dir, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  const stdout = res.stdout.trim();
  if (!stdout) throw new Error(`CLI produced no output (exit=${res.status}): ${res.stderr}`);
  return { status: res.status ?? 1, json: JSON.parse(stdout) as CliResult['json'] };
}

function data<T>(res: CliResult): T {
  if (!res.json.ok) throw new Error(`CLI failed: ${JSON.stringify(res.json.error)}`);
  return res.json.data as T;
}

/** A fresh copy of the two-document project, optionally set up with both documents. */
function project(opts: { init?: boolean } = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kf-'));
  tempDirs.push(dir);
  fs.cpSync(FIXTURE, dir, { recursive: true });
  fs.rmSync(path.join(dir, 'README.md'));
  if (opts.init) data(cli(dir, 'init', '--root', MAIN, '--supplement', SUPP));
  return dir;
}

function edit(dir: string, rel: string, change: (text: string) => string): void {
  const file = path.join(dir, rel);
  fs.writeFileSync(file, change(fs.readFileSync(file, 'utf8')));
}

type Finding = { code: string; relPath?: string; details?: Record<string, unknown> };
const codes = (findings: Finding[]) => findings.map((f) => f.code);

describe('KF-P5/#9 "set-up wrote rootTex main.tex without checking it exists"', () => {
  it('v1: init without --root in a two-document folder lists both instead of guessing', () => {
    const dir = project();
    const res = cli(dir, 'init');
    expect(res.status).not.toBe(0);
    expect(res.json.error?.message).toContain(`${MAIN} (main)`);
    expect(res.json.error?.message).toContain(`${SUPP} (supplement)`);
    expect(res.json.error?.message).not.toContain('article_old.tex');
    expect(fs.existsSync(path.join(dir, 'palimtex'))).toBe(false);
  });

  it('v2: init without --root finds a single document in a subfolder', () => {
    const dir = project();
    fs.rmSync(path.join(dir, SUPP));
    const res = data<{ config: { rootTex: string } }>(cli(dir, 'init'));
    expect(res.config.rootTex).toBe(MAIN);
  });

  it('v3: init with a --root that does not exist creates nothing', () => {
    const dir = project();
    const res = cli(dir, 'init', '--root', 'main.tex');
    expect(res.status).not.toBe(0);
    expect(res.json.error?.message).toContain('main.tex');
    expect(fs.existsSync(path.join(dir, 'palimtex'))).toBe(false);
  });

  it('v4: init with --root and --supplement records both documents', () => {
    const dir = project({ init: true });
    const roots = data<{ roots: Array<{ path: string; role: string }> }>(cli(dir, 'roots', 'list'));
    expect(roots.roots.map((r) => [r.path, r.role])).toEqual([
      [MAIN, 'main'],
      [SUPP, 'supplement'],
    ]);
  });
});

describe('KF-P6 "palimtex status still reports rootTex: null after config.json names a file"', () => {
  it('v1: a project set up without the CLI (no init event) reports its root', () => {
    const dir = project();
    initProject(dir, { rootTex: MAIN });
    expect(data(cli(dir, 'status'))).toMatchObject({ rootTex: MAIN, rootTexExists: true });
  });

  it('v2: editing config.json to another root is reported right away', () => {
    const dir = project({ init: true });
    const configPath = path.join(dir, 'palimtex', 'config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(configPath, JSON.stringify({ ...config, rootTex: SUPP, roots: undefined }));
    expect(data(cli(dir, 'status'))).toMatchObject({ rootTex: SUPP, rootTexExists: true });
  });

  it('v3: a root that was deleted is reported as missing, not as null', () => {
    const dir = project({ init: true });
    fs.rmSync(path.join(dir, MAIN));
    expect(data(cli(dir, 'status'))).toMatchObject({ rootTex: MAIN, rootTexExists: false });
  });
});

describe('KF-P7 "verify looks for \\includegraphics files from the project root"', () => {
  it('v1: figures next to each document are found', () => {
    const dir = project({ init: true });
    const report = data<{ findings: Finding[] }>(cli(dir, 'verify'));
    expect(codes(report.findings)).not.toContain('MISSING_ASSET');
  });

  it('v2: a figure that really is missing is the only one reported, for its document', () => {
    const dir = project({ init: true });
    fs.rmSync(path.join(dir, 'src', 'figures', 'supp', 'curve_b.png'));
    const missing = data<{ findings: Finding[] }>(cli(dir, 'verify')).findings.filter(
      (f) => f.code === 'MISSING_ASSET',
    );
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatchObject({ relPath: SUPP, details: { rootTex: SUPP } });
  });

  it('v3: a bare name found through \\graphicspath is not reported', () => {
    const dir = project({ init: true });
    edit(dir, MAIN, (t) =>
      t.replace('\\usepackage{amsmath}', '\\usepackage{amsmath}\n\\graphicspath{{figures/main/}}'),
    );
    edit(dir, 'src/sections/approach.tex', (t) => t.replace('{figures/main/diagram}', '{diagram}'));
    const report = data<{ findings: Finding[] }>(cli(dir, 'verify'));
    expect(codes(report.findings)).not.toContain('MISSING_ASSET');
  });
});

describe('KF-P8 "verify --compile can\'t find the class file next to the main .tex"', () => {
  it('v1: both documents compile with the local class', () => {
    const dir = project({ init: true });
    const report = data<{
      findings: Finding[];
      summary: {
        shadowCompile?: { ok: boolean };
        documents: Array<{ shadowCompile?: { ok: boolean } }>;
      };
    }>(cli(dir, 'verify', '--compile'));
    expect(report.summary.shadowCompile?.ok).toBe(true);
    expect(report.summary.documents.map((d) => d.shadowCompile?.ok)).toEqual([true, true]);
  }, 120000);

  it('v2: --root compiles just that document', () => {
    const dir = project({ init: true });
    const report = data<{ summary: { shadowCompile?: { ok: boolean }; documents?: unknown } }>(
      cli(dir, 'verify', '--compile', '--root', SUPP),
    );
    expect(report.summary.shadowCompile?.ok).toBe(true);
    expect(report.summary.documents).toBeUndefined();
  }, 120000);

  it('v3: a class file that is really missing fails clearly instead of crashing', () => {
    const dir = project({ init: true });
    fs.rmSync(path.join(dir, 'src', 'localclass.cls'));
    const report = data<{ findings: Finding[] }>(cli(dir, 'verify', '--compile', '--root', MAIN));
    expect(codes(report.findings)).toContain('SHADOW_COMPILE_FAILED');
  }, 120000);

  it('v4: palimtex render also runs TeX inside the root .tex folder', () => {
    const dir = project({ init: true });
    expect(data(cli(dir, 'render', '--mode', 'canonical'))).toMatchObject({ ok: true });
    const supp = data<{ ok: boolean; pdfPath: string; renderedCopyPath?: string }>(
      cli(dir, 'render', '--mode', 'canonical', '--root', SUPP),
    );
    expect(supp.ok).toBe(true);
    // Since 2026-12-08 (project shape) a recorded PDF is `manuscript.pdf` in its build's folder;
    // the supplement's own copy and its words say which document was built.
    expect(supp.renderedCopyPath).toBe(path.join(dir, 'rendered_pdfs', 'supplement.pdf'));
    expect(wordsOf(supp.pdfPath)).toContain('Supplementary Material');
  }, 120000);
});

describe('KF-M2 "both documents should be able to cross-reference"', () => {
  it('v1: typed supplement numbers within range raise nothing', () => {
    const dir = project({ init: true });
    const report = data<{ findings: Finding[] }>(cli(dir, 'verify'));
    expect(codes(report.findings)).not.toContain('SUPPLEMENT_REF_OUT_OF_RANGE');
  });

  it.each([
    ['Supplementary Figure S3', 'figure', 3],
    ['Fig.~S4', 'figure', 4],
    ['Supplementary Table~S2', 'table', 2],
    ['Tables S5', 'table', 5],
  ])('v2: "%s" beyond the supplement is flagged', (mention, kind, number) => {
    const dir = project({ init: true });
    edit(dir, 'src/sections/findings.tex', (t) => `${t}See ${mention}.\n`);
    const flagged = data<{ findings: Finding[] }>(cli(dir, 'verify')).findings.filter(
      (f) => f.code === 'SUPPLEMENT_REF_OUT_OF_RANGE',
    );
    expect(flagged).toHaveLength(1);
    expect(flagged[0]!.details).toMatchObject({ kind, number });
  });

  it('v3: a commented-out mention is ignored', () => {
    const dir = project({ init: true });
    edit(dir, 'src/sections/findings.tex', (t) => `${t}% See Supplementary Figure S9.\n`);
    const report = data<{ findings: Finding[] }>(cli(dir, 'verify'));
    expect(codes(report.findings)).not.toContain('SUPPLEMENT_REF_OUT_OF_RANGE');
  });

  it('v4: \\ref into the supplement is broken without \\externaldocument and fine with it', () => {
    const dir = project({ init: true });
    edit(dir, 'src/sections/findings.tex', (t) => `${t}See Figure~\\ref{fig:s-errors}.\n`);
    const broken = data<{ findings: Finding[] }>(cli(dir, 'verify')).findings.filter(
      (f) => f.code === 'BROKEN_REF',
    );
    expect(broken).toHaveLength(1);
    expect(broken[0]!.details).toMatchObject({ rootTex: MAIN, definedIn: SUPP });
    edit(dir, MAIN, (t) =>
      t.replace(
        '\\usepackage{amsmath}',
        '\\usepackage{amsmath}\n\\usepackage{xr}\n\\externaldocument{supplement}',
      ),
    );
    const report = data<{ findings: Finding[] }>(cli(dir, 'verify'));
    expect(codes(report.findings)).not.toContain('BROKEN_REF');
  });
});

describe('KF-#7 "for unconnected bibs: choose which ones to connect"', () => {
  it('v1: connecting a file to the main document proposes the \\bibliography change', () => {
    const dir = project({ init: true });
    const res = data<{
      revisions: Array<{ sourceOps: Array<{ relPath: string; replacement: string }> }>;
    }>(cli(dir, 'bib', 'connect', 'src/extra.bib'));
    expect(res.revisions[0]!.sourceOps[0]).toMatchObject({
      relPath: MAIN,
      replacement: '\\bibliography{refs,extra}',
    });
  });

  it('v2: connecting it again is refused with a clear message', () => {
    const dir = project({ init: true });
    data(cli(dir, 'bib', 'connect', 'src/extra.bib'));
    edit(dir, MAIN, (t) => t.replace('\\bibliography{refs}', '\\bibliography{refs,extra}'));
    const res = cli(dir, 'bib', 'connect', 'src/extra.bib');
    expect(res.status).not.toBe(0);
    expect(res.json.error?.message).toContain('already');
  });

  it('v3: connecting to the supplement changes only the supplement', () => {
    const dir = project({ init: true });
    const res = data<{ revisions: Array<{ sourceOps: Array<{ relPath: string }> }> }>(
      cli(dir, 'bib', 'connect', 'src/extra.bib', '--root', SUPP),
    );
    expect(res.revisions[0]!.sourceOps[0]!.relPath).toBe(SUPP);
  });
});

describe('KF-#8 "a one-off mode that keeps only the latest rendered PDF"', () => {
  it('v1: a latest-only supplement keeps one PDF while the main text keeps versions', () => {
    const dir = project({ init: true });
    data(cli(dir, 'roots', 'history', SUPP, 'latest-only'));
    for (let i = 0; i < 2; i += 1) {
      expect(data(cli(dir, 'render', '--mode', 'canonical', '--root', SUPP))).toMatchObject({
        ok: true,
      });
    }
    expect(
      data<{ buildId?: string }>(cli(dir, 'render', '--mode', 'canonical')).buildId,
    ).toBeDefined();
    const history = data<{ builds: Array<{ build: { rootTex: string } }> }>(
      cli(dir, 'pdf', 'history'),
    );
    expect(history.builds.map((b) => b.build.rootTex)).toEqual(['article.tex']);
    expect(fs.existsSync(path.join(dir, 'rendered_pdfs', 'supplement.pdf'))).toBe(true);
  }, 180000);

  it('v2: --no-archive keeps only the latest copy for that one render', () => {
    const dir = project({ init: true });
    const res = data<{ ok: boolean; buildId?: string }>(
      cli(dir, 'render', '--mode', 'canonical', '--no-archive'),
    );
    expect(res).toMatchObject({ ok: true });
    expect(res.buildId).toBeUndefined();
  }, 120000);
});

describe('KF-P10 "session capture has no option to link its revisions to the comment they answer"', () => {
  function capture(dir: string, ...extra: string[]): CliResult {
    const started = data<{ session: { sessionId: string }; stagingDir: string }>(
      cli(dir, 'session', 'start', '--name', 'answer', '--agent', 'agent'),
    );
    fs.appendFileSync(
      path.join(started.stagingDir, 'src', 'sections', 'findings.tex'),
      'One more sentence.\n',
    );
    return cli(dir, 'session', 'capture', started.session.sessionId, ...extra);
  }
  function comment(dir: string, quote: string): string {
    return data<{ commentId: string }>(
      cli(
        dir,
        'comments',
        'add',
        '--file',
        'src/sections/findings.tex',
        '--quote',
        quote,
        '--body',
        'Expand this.',
      ),
    ).commentId;
  }

  it('v1: --comment links every captured revision to the comment', () => {
    const dir = project({ init: true });
    const id = comment(dir, 'shortened the slowest station');
    const res = data<{ revisions: Array<{ commentIds: string[] }> }>(capture(dir, '--comment', id));
    expect(res.revisions.every((r) => r.commentIds.includes(id))).toBe(true);
    const got = data<{ linkedRevisionIds: string[] }>(cli(dir, 'comments', 'get', id));
    expect(got.linkedRevisionIds).toHaveLength(res.revisions.length);
  });

  it('v2: several comments at once', () => {
    const dir = project({ init: true });
    const ids = [
      comment(dir, 'shortened the slowest station'),
      comment(dir, 'Error rates by shift'),
    ];
    const res = data<{ revisions: Array<{ commentIds: string[] }> }>(
      capture(dir, '--comment', ids.join(',')),
    );
    expect(res.revisions[0]!.commentIds).toEqual(ids);
  });

  it('v3: an unknown comment is refused and nothing is captured', () => {
    const dir = project({ init: true });
    const res = capture(dir, '--comment', 'C404');
    expect(res.status).not.toBe(0);
    expect(res.json.error?.message).toContain('C404');
    expect(
      data<{ counts: { revisionsPending: number } }>(cli(dir, 'status')).counts.revisionsPending,
    ).toBe(0);
  });
});

describe('KF-P13–P16 PDF comments an agent has to work through', () => {
  /** A PDF rendered by the project's own scripts, outside PalimTeX (no build record). */
  function externalPdf(dir: string): string {
    const pdfPath = path.join(dir, 'exports', 'appendix_draft.pdf');
    fs.mkdirSync(path.dirname(pdfPath), { recursive: true });
    fs.writeFileSync(pdfPath, '%PDF-1.4\n% exported elsewhere\ntrailer\n<<>>\n%%EOF\n');
    return pdfPath;
  }
  function pdfComment(
    dir: string,
    pdfPath: string,
    input: Partial<Parameters<typeof anchorPdfSelectionToSource>[0]>,
  ) {
    const { anchor } = anchorPdfSelectionToSource({
      projectRoot: dir,
      pdfPath,
      page: 2,
      rects: [{ x: 180, y: 240, w: 12, h: 12 }],
      pdfBuildHash: sha256(fs.readFileSync(pdfPath)),
      ...input,
    });
    return createComment(
      dir,
      { kind: 'human', name: 'reviewer' },
      {
        body: 'Axis labels are too small.',
        anchor: { kind: 'prebuilt', anchor: { ...anchor, anchorId: 'ANC-PENDING' } },
      },
    );
  }
  type Listed = {
    commentId: string;
    location: Record<string, unknown> & { pdf?: Record<string, unknown> };
  };

  it('v1 (P14/P15): a comment on an untracked PDF names its file and page in the list', () => {
    const dir = project({ init: true });
    const c = pdfComment(dir, externalPdf(dir), {
      isPointSelection: true,
      point: { x: 186, y: 246 },
      nearbyText: 'Figure 2. Error rate by shift.',
    });
    const listed = data<{ comments: Listed[] }>(
      cli(dir, 'comments', 'list', '--pdf', 'exports/appendix_draft.pdf', '--page', '2'),
    ).comments;
    expect(listed.map((l) => l.commentId)).toEqual([c.commentId]);
    expect(listed[0]!.location).toMatchObject({
      reliability: 'pdf_only',
      confidence: 0,
      pdf: {
        relPath: 'exports/appendix_draft.pdf',
        page: 2,
        kind: 'point',
        nearbyText: 'Figure 2. Error rate by shift.',
        buildAssociation: 'untracked',
      },
    });
  });

  it('v2 (P15): the --pdf filter also takes an absolute path, and other pages are excluded', () => {
    const dir = project({ init: true });
    const pdfPath = externalPdf(dir);
    pdfComment(dir, pdfPath, { selectedText: 'Error rates by shift' });
    expect(
      data<{ comments: unknown[] }>(cli(dir, 'comments', 'list', '--pdf', pdfPath)).comments,
    ).toHaveLength(1);
    expect(
      data<{ comments: unknown[] }>(cli(dir, 'comments', 'list', '--pdf', pdfPath, '--page', '3'))
        .comments,
    ).toHaveLength(0);
  });

  it('v3 (P13): a selected range keeps its text and is not a point', () => {
    const dir = project({ init: true });
    const c = pdfComment(dir, externalPdf(dir), {
      rects: [
        { x: 72, y: 300, w: 400, h: 12 },
        { x: 72, y: 314, w: 200, h: 12 },
      ],
      selectedText: 'Error rates by shift are reported',
    });
    const got = data<{ location: { pdf: Record<string, unknown> } }>(
      cli(dir, 'comments', 'get', c.commentId),
    );
    expect(got.location.pdf).toMatchObject({
      kind: 'text',
      quote: 'Error rates by shift are reported',
    });
  });

  it('v4 (P16): an older record with confidence 1 next to mappingConfidence 0 reads as one value', () => {
    const dir = project({ init: true });
    const legacy: Anchor = {
      anchorId: 'ANC-0001',
      kind: 'pdf_only',
      historical: {
        pdf: {
          page: 5,
          rects: [{ x: 1, y: 2, w: 12, h: 12 }],
          buildAssociation: 'legacy_unknown',
          mappingConfidence: 0,
        },
      },
      current: {
        status: 'pdf_only',
        confidence: 1,
        pdf: { page: 5, rects: [{ x: 1, y: 2, w: 12, h: 12 }] },
      },
    };
    transact(dir, { kind: 'human', name: 'reviewer' }, () => [
      {
        type: 'comment.created',
        payload: {
          comment: {
            commentId: 'C001',
            anchor: legacy,
            body: 'Older comment',
            author: { kind: 'human', name: 'reviewer' },
            status: 'open',
            replies: [],
            linkedRevisionIds: [],
            conflictsWithCommentIds: [],
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        },
      },
    ]);
    const got = data<{ anchor: Anchor; location: { confidence: number } }>(
      cli(dir, 'comments', 'get', 'C001'),
    );
    expect(got.anchor.current.confidence).toBe(0);
    expect(got.location.confidence).toBe(0);
  });
});

describe('KF-P9 "session start copies the whole project into palimtex/staging/ and leaves the copy there after capture"', () => {
  function start(dir: string, ...extra: string[]) {
    return data<{ session: { sessionId: string }; stagingDir: string; fileCount: number }>(
      cli(dir, 'session', 'start', '--name', 'edit', '--agent', 'agent', ...extra),
    );
  }

  it("v1: only the documents' folder is copied, not unrelated folders or backups", () => {
    const dir = project({ init: true });
    fs.mkdirSync(path.join(dir, 'results', 'runs'), { recursive: true });
    for (let i = 0; i < 50; i += 1)
      fs.writeFileSync(path.join(dir, 'results', 'runs', `run${i}.csv`), 'x\n');
    const started = start(dir, '--staging', 'project');
    expect(fs.existsSync(path.join(started.stagingDir, 'results'))).toBe(false);
    expect(fs.existsSync(path.join(started.stagingDir, 'src', 'backup_old'))).toBe(false);
    expect(fs.existsSync(path.join(started.stagingDir, MAIN))).toBe(true);
    expect(started.fileCount).toBeLessThan(20);
  });

  it('v2: --staging temp keeps the copy out of the project folder, and capture removes it', () => {
    const dir = project({ init: true });
    const started = start(dir, '--staging', 'temp');
    expect(path.resolve(started.stagingDir).startsWith(path.resolve(os.tmpdir()))).toBe(true);
    expect(fs.readdirSync(path.join(dir, 'palimtex', 'staging', 'sessions'))).toEqual([]);
    fs.appendFileSync(path.join(started.stagingDir, 'src', 'sections', 'findings.tex'), 'More.\n');
    data(cli(dir, 'session', 'capture', started.session.sessionId));
    expect(fs.existsSync(started.stagingDir)).toBe(false);
  });

  it('v3: an incremental capture keeps the copy; the final capture removes it', () => {
    const dir = project({ init: true });
    const started = start(dir, '--staging', 'project');
    const file = path.join(started.stagingDir, 'src', 'sections', 'findings.tex');
    fs.appendFileSync(file, 'First.\n');
    data(cli(dir, 'session', 'capture', started.session.sessionId, '--incremental'));
    expect(fs.existsSync(started.stagingDir)).toBe(true);
    fs.appendFileSync(file, 'Second.\n');
    data(cli(dir, 'session', 'capture', started.session.sessionId));
    expect(fs.readdirSync(path.join(dir, 'palimtex', 'staging', 'sessions'))).toEqual([]);
  });
});

describe('KF-P3 "Session capture puts images in a separate card … so accepting only one side breaks the build"', () => {
  const PNG = fs.readFileSync(path.join(FIXTURE, 'src', 'figures', 'supp', 'curve_a.png'));
  type Captured = {
    revisions: Array<{
      revisionId: string;
      groupId?: string;
      explanation: string;
      assetOps: Array<{ targetRelPath: string }>;
    }>;
  };

  function captureWithFigure(
    dir: string,
    include: string,
    figure = 'src/figures/supp/curve_c.png',
  ): Captured {
    const started = data<{ session: { sessionId: string }; stagingDir: string }>(
      cli(dir, 'session', 'start', '--name', 'figure', '--agent', 'agent', '--staging', 'project'),
    );
    fs.writeFileSync(path.join(started.stagingDir, figure), PNG);
    edit(started.stagingDir, SUPP, (t) =>
      t.replace('\\end{document}', `${include}\n\\end{document}`),
    );
    return data<Captured>(cli(dir, 'session', 'capture', started.session.sessionId));
  }

  it.each([
    [
      'a path with folders and no extension (the original case)',
      '\\includegraphics[width=0.4\\linewidth]{figures/supp/curve_c}',
    ],
    [
      'a bare name through \\graphicspath',
      '\\graphicspath{{figures/supp/}}\n\\includegraphics{curve_c}',
    ],
    ['the file name with extension and ./ prefix', '\\includegraphics{./figures/supp/curve_c.png}'],
  ])(
    'v1: a new figure included as %s is on the same card as its .tex change',
    (_label, include) => {
      const dir = project({ init: true });
      const captured = captureWithFigure(dir, include);
      expect(captured.revisions).toHaveLength(1);
      expect(captured.revisions[0]!.assetOps.map((a) => a.targetRelPath)).toEqual([
        'src/figures/supp/curve_c.png',
      ]);
    },
  );

  it('v2: a figure no .tex change names is grouped and named; accepting the .tex side brings it along', () => {
    const dir = project({ init: true });
    const captured = captureWithFigure(
      dir,
      '\\newcommand{\\extrafig}{curve}% figure included through a macro',
    );
    const [tex, figure] = captured.revisions;
    expect(figure!.explanation).toContain('src/figures/supp/curve_c.png');
    expect(tex!.groupId).toBe(figure!.groupId);
    data(cli(dir, 'revisions', 'accept', tex!.revisionId, '--human-confirm'));
    expect(fs.existsSync(path.join(dir, 'src', 'figures', 'supp', 'curve_c.png'))).toBe(true);
  });
});

describe('KF-P11 "Every captured revision gets the same batch-level explanation"', () => {
  function startAndEdit(dir: string): string {
    const started = data<{ session: { sessionId: string }; stagingDir: string }>(
      cli(dir, 'session', 'start', '--name', 'polish', '--agent', 'agent', '--staging', 'project'),
    );
    edit(started.stagingDir, 'src/sections/findings.tex', (t) => t.replace('shortened', 'cut'));
    edit(started.stagingDir, SUPP, (t) => t.replace('Error rate by shift.', 'Errors per shift.'));
    return started.session.sessionId;
  }
  type Captured = {
    batch: { provenance: { instruction?: string } };
    revisions: Array<{
      explanation: string;
      commentIds: string[];
      sourceOps: Array<{ relPath: string }>;
    }>;
  };

  it('v1: each card says what its own file changes; the instruction stays on the batch', () => {
    const dir = project({ init: true });
    const captured = data<Captured>(
      cli(dir, 'session', 'capture', startAndEdit(dir), '--instruction', 'Polish wording'),
    );
    const [first, second] = captured.revisions.map((r) => r.explanation);
    expect(first).not.toBe(second);
    expect(first).toContain('replaced "');
    expect(captured.revisions.map((r) => r.explanation).some((e) => e === 'Polish wording')).toBe(
      false,
    );
    expect(captured.batch.provenance.instruction).toBe('Polish wording');
  });

  it('v2: a notes file gives a file its own explanation and comment link', () => {
    const dir = project({ init: true });
    const commentId = data<{ commentId: string }>(
      cli(
        dir,
        'comments',
        'add',
        '--file',
        SUPP,
        '--quote',
        'Error rate by shift.',
        '--body',
        'Shorter caption.',
      ),
    ).commentId;
    const notes = path.join(dir, 'notes.json');
    fs.writeFileSync(
      notes,
      JSON.stringify({ [SUPP]: { explanation: 'Shorten the caption.', commentIds: [commentId] } }),
    );
    const captured = data<Captured>(
      cli(dir, 'session', 'capture', startAndEdit(dir), '--notes', notes),
    );
    const supp = captured.revisions.find((r) => r.sourceOps[0]!.relPath === SUPP)!;
    expect(supp).toMatchObject({ explanation: 'Shorten the caption.', commentIds: [commentId] });
  });

  it('v3: a note for a file the capture did not change is refused and nothing is captured', () => {
    const dir = project({ init: true });
    const notes = path.join(dir, 'notes.json');
    fs.writeFileSync(
      notes,
      JSON.stringify({ 'src/sections/introduction.tex': { explanation: 'x' } }),
    );
    const res = cli(dir, 'session', 'capture', startAndEdit(dir), '--notes', notes);
    expect(res.status).not.toBe(0);
    expect(res.json.error?.message).toContain('src/sections/introduction.tex');
    expect(
      data<{ counts: { revisionsPending: number } }>(cli(dir, 'status')).counts.revisionsPending,
    ).toBe(0);
  });
});

describe('KF-#11 "comment on any pdf and save comment natively to pdf … and the agent can still see it"', () => {
  async function readingPdf(dir: string, opts: { signed?: boolean; foreignNote?: boolean } = {}) {
    const { PDFDocument, PDFName, PDFString, StandardFonts } = await import('pdf-lib');
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([612, 792]);
    page.drawText('A paper being read, with a key claim worth checking.', {
      x: 72,
      y: 700,
      size: 10,
      font,
    });
    if (opts.foreignNote) {
      // A sticky note made in another reader app (no PalimTeX id).
      const note = doc.context.register(
        doc.context.obj({
          Type: 'Annot',
          Subtype: 'Text',
          Rect: [300, 500, 320, 520],
          Contents: PDFString.of('Where does this number come from?'),
          T: PDFString.of('Colleague'),
        }),
      );
      page.node.addAnnot(note);
    }
    if (opts.signed) {
      doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [], SigFlags: 3 }));
    }
    const file = path.join(dir, 'paper.pdf');
    fs.writeFileSync(file, await doc.save());
    return file;
  }
  function looseDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kf-reading-'));
    tempDirs.push(dir);
    return dir;
  }
  type Notes = {
    sha256: string;
    notes: Array<{
      id: string;
      kind: string;
      contents: string;
      author?: string;
      quote?: string;
      resolved: boolean;
      replies: Array<{ contents: string }>;
    }>;
  };

  it('v1: an agent adds, reads, replies to and resolves comments in a PDF outside any project', async () => {
    const dir = looseDir();
    const pdf = await readingPdf(dir);
    const added = data<Notes & { changed: { id: string } }>(
      cli(
        dir,
        'pdf',
        'notes',
        pdf,
        '--add',
        '--page',
        '1',
        '--rect',
        '72,82,300,12',
        '--kind',
        'highlight',
        '--quote',
        'a key claim',
        '--body',
        'Is this claim supported?',
        '--author',
        'agent',
      ),
    );
    const id = added.changed.id;
    data(cli(dir, 'pdf', 'notes', pdf, '--reply', id, '--body', 'Yes: see the second table.'));
    const listed = data<Notes>(
      cli(dir, 'pdf', 'notes', pdf, '--resolve', id, '--author', 'reader'),
    );
    expect(listed.notes).toEqual([
      expect.objectContaining({
        id,
        kind: 'highlight',
        contents: 'Is this claim supported?',
        quote: 'a key claim',
        resolved: true,
        replies: [expect.objectContaining({ contents: 'Yes: see the second table.' })],
      }),
    ]);
    expect(fs.existsSync(path.join(dir, 'palimtex'))).toBe(false);
  });

  it('v2: notes made in another reader app are listed and can be answered', async () => {
    const dir = looseDir();
    const pdf = await readingPdf(dir, { foreignNote: true });
    const [note] = data<Notes>(cli(dir, 'pdf', 'notes', pdf)).notes;
    expect(note).toMatchObject({
      kind: 'note',
      contents: 'Where does this number come from?',
      author: 'Colleague',
    });
    const answered = data<Notes>(
      cli(dir, 'pdf', 'notes', pdf, '--reply', note!.id, '--body', 'From the appendix.'),
    );
    expect(answered.notes[0]!.replies.map((r) => r.contents)).toEqual(['From the appendix.']);
  });

  it('v3: a PDF changed since it was read is not overwritten', async () => {
    const dir = looseDir();
    const pdf = await readingPdf(dir);
    const { sha256: before } = data<Notes>(cli(dir, 'pdf', 'notes', pdf));
    fs.appendFileSync(pdf, '\n% saved by another app\n');
    const onDisk = fs.readFileSync(pdf);
    const res = cli(
      dir,
      'pdf',
      'notes',
      pdf,
      '--add',
      '--page',
      '1',
      '--rect',
      '1,1,12,12',
      '--body',
      'x',
      '--expect-sha',
      before,
    );
    expect(res.json.error?.code).toBe('PDF_CHANGED');
    expect(fs.readFileSync(pdf).equals(onDisk)).toBe(true);
  });

  it('v4: a signed PDF is left unchanged', async () => {
    const dir = looseDir();
    const pdf = await readingPdf(dir, { signed: true });
    const before = fs.readFileSync(pdf);
    const res = cli(
      dir,
      'pdf',
      'notes',
      pdf,
      '--add',
      '--page',
      '1',
      '--rect',
      '1,1,12,12',
      '--body',
      'x',
    );
    expect(res.json.error?.code).toBe('PDF_SIGNED');
    expect(fs.readFileSync(pdf).equals(before)).toBe(true);
  });

  it('v5: the version before each save: on this computer outside a project (KF D47), one backup in palimtex/ storage inside one', async () => {
    const dir = looseDir();
    const machine = process.env.PALIMTEX_MACHINE_DIR!;
    const pdf = await readingPdf(dir);
    for (const body of ['one', 'two']) {
      data(
        cli(
          dir,
          'pdf',
          'notes',
          pdf,
          '--add',
          '--page',
          '1',
          '--rect',
          '1,1,12,12',
          '--body',
          body,
        ),
      );
    }
    expect(fs.readdirSync(dir)).toEqual([path.basename(pdf)]);
    const record = untrackedPdfRecordOf(pdf)!;
    expect(record.versions).toHaveLength(2);
    expect(fs.readdirSync(path.join(machine, 'pdfs', record.recordId, 'versions')).sort()).toEqual(
      record.versions.map((version) => version.file).sort(),
    );

    const proj = project({ init: true });
    fs.mkdirSync(path.join(proj, 'reading'));
    const inProject = await readingPdf(path.join(proj, 'reading'));
    data(
      cli(
        proj,
        'pdf',
        'notes',
        inProject,
        '--add',
        '--page',
        '1',
        '--rect',
        '1,1,12,12',
        '--body',
        'x',
      ),
    );
    expect(fs.readdirSync(path.join(proj, 'palimtex', 'state', 'pdf-backups'))).toHaveLength(1);
    expect(fs.existsSync(path.join(proj, 'reading', '.palimtex-pdf-backups'))).toBe(false);
    expect(untrackedPdfRecordOf(inProject)).toBeUndefined();
  });
});

describe('KF-#8 resumes "two canonical resumes, each with full version control; a tailored copy generated per position keeps one copy"', () => {
  const RESUMES = fileURLToPath(new URL('../../../tests/fixtures/resume-set', import.meta.url));
  const A = 'fictional_resume.tex';
  const B = 'fictional_project_management_canonical.tex';
  const T = 'fictional_resume_tailored.tex';
  type Build = {
    build: {
      buildId: string;
      rootTex: string;
      buildType: string;
      artifacts: { pdfRelPath?: string; manifestRelPath: string };
    };
  };

  function resumes(init = true): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kf-resumes-'));
    tempDirs.push(dir);
    fs.cpSync(RESUMES, dir, { recursive: true });
    fs.rmSync(path.join(dir, 'README.md'));
    if (init) data(cli(dir, 'init', '--root', A, '--root', B, '--root', T, '--latest-only', T));
    return dir;
  }
  const history = (dir: string, root?: string) =>
    data<{ builds: Build[] }>(cli(dir, 'pdf', 'history', ...(root ? ['--root', root] : []))).builds;
  const render = (dir: string, root: string, mode = 'canonical') =>
    data<{ ok: boolean; buildId?: string; noRedlineChanges?: boolean; pdfPath?: string }>(
      cli(dir, 'render', '--mode', mode, '--root', root),
    );

  it('v1: setup without --root lists all three resumes and suggests latest-only for the tailored one', () => {
    const dir = resumes(false);
    const res = cli(dir, 'init');
    expect(res.status).not.toBe(0);
    expect(res.json.error?.message).toContain(`${A} (main)`);
    expect(res.json.error?.message).toContain(`${B} (main)`);
    expect(res.json.error?.message).toContain(`${T} (main, latest-only suggested)`);
    expect(fs.existsSync(path.join(dir, 'palimtex'))).toBe(false);
  });

  it('v2: three independent documents, the tailored one latest-only', () => {
    const dir = resumes();
    expect(data<{ roots: unknown[] }>(cli(dir, 'roots', 'list')).roots).toEqual([
      { path: A, role: 'main' },
      { path: B, role: 'main' },
      { path: T, role: 'main', history: 'latest-only' },
    ]);
    const report = data<{
      findings: Finding[];
      summary: { documents: Array<{ rootTex: string; errors: number }> };
    }>(cli(dir, 'verify'));
    expect(report.summary.documents.map((d) => [d.rootTex, d.errors])).toEqual([
      [A, 0],
      [B, 0],
      [T, 0],
    ]);
    expect(codes(report.findings)).not.toContain('SUPPLEMENT_REF_OUT_OF_RANGE');
  });

  it('v3: each canonical resume keeps its own versions and latest copy', () => {
    const dir = resumes();
    render(dir, A);
    edit(dir, A, (t) => t.replace('\\end{document}', '% second version\n\\end{document}'));
    render(dir, A);
    render(dir, B);
    expect(history(dir, A).map((b) => b.build.rootTex)).toEqual([A, A]);
    expect(history(dir, B).map((b) => b.build.rootTex)).toEqual([B]);
    const rendered = path.join(dir, 'rendered_pdfs');
    expect(fs.readdirSync(rendered).sort()).toEqual([
      'fictional_project_management_canonical.pdf',
      'fictional_resume.pdf',
    ]);
    // Each version is kept with its record, by day, inside palimtex/ (2026-12-08 project shape).
    for (const { build } of [...history(dir, A), ...history(dir, B)]) {
      expect(build.artifacts.pdfRelPath).toBe(
        `${path.posix.dirname(build.artifacts.manifestRelPath)}/manuscript.pdf`,
      );
      expect(build.artifacts.pdfRelPath).toMatch(/^palimtex\/build\/archive\/\d{4}-\d{2}-\d{2}\//);
      expect(fs.existsSync(path.join(dir, build.artifacts.pdfRelPath!))).toBe(true);
    }
  }, 180000);

  it('v4: the tailored copy, regenerated for a new posting, keeps exactly one PDF and no versions', () => {
    const dir = resumes();
    const first = render(dir, T);
    const latest = path.join(dir, 'rendered_pdfs', 'fictional_resume_tailored.pdf');
    const firstBytes = fs.readFileSync(latest);
    edit(dir, T, (t) =>
      t.replace(
        'Target: Martian Floating-Brick Assembly Specialist',
        'Target: Lunar Dome Seal Inspector',
      ),
    );
    const second = render(dir, T);
    expect([first.ok, second.ok, first.buildId, second.buildId]).toEqual([
      true,
      true,
      undefined,
      undefined,
    ]);
    expect(fs.readFileSync(latest).equals(firstBytes)).toBe(false);
    expect(history(dir, T)).toEqual([]);
    const tailoredFiles = fs
      .readdirSync(dir, { recursive: true })
      .map(String)
      .filter((f) => f.includes('fictional_resume_tailored') && f.endsWith('.pdf'));
    // One PDF in the whole project: no version anywhere, not even inside palimtex/.
    expect(tailoredFiles).toEqual(['rendered_pdfs/fictional_resume_tailored.pdf']);
  }, 180000);

  it('v5: a suggestion on one resume gives only that resume a Redline', () => {
    const dir = resumes();
    const proposal = path.join(dir, 'proposal.json');
    fs.writeFileSync(
      proposal,
      JSON.stringify({
        revisions: [
          {
            explanation: 'Tighter wording',
            sourceOps: [
              {
                relPath: B,
                expectedOriginal: 'Operations professional',
                replacement: 'Delivery-focused operations professional',
              },
            ],
          },
        ],
      }),
    );
    data(cli(dir, 'revisions', 'propose', '--file', proposal));
    expect(render(dir, A, 'redline')).toMatchObject({ noRedlineChanges: true });
    expect(render(dir, B, 'redline').noRedlineChanges).toBeFalsy();
  }, 180000);

  it('v6: archive retention counts each resume separately', () => {
    const dir = resumes();
    render(dir, A);
    edit(dir, A, (t) => t.replace('\\end{document}', '% second version\n\\end{document}'));
    render(dir, A);
    render(dir, B);
    data(cli(dir, 'pdf', 'archive', 'configure', '--recent', '1', '--daily-days', '0'));
    const plan = data<{ eligibleBuilds: Array<{ buildId: string }> }>(
      cli(dir, 'pdf', 'archive', 'cleanup', '--dry-run'),
    );
    const [olderA] = history(dir, A).slice(-1);
    expect(plan.eligibleBuilds.map((b) => b.buildId)).toEqual([olderA!.build.buildId]);
  }, 180000);

  it('v7: comments stay with the resume they were made on', () => {
    const dir = resumes();
    data(
      cli(
        dir,
        'comments',
        'add',
        '--file',
        B,
        '--quote',
        'Small Moon Lantern Week',
        '--body',
        'Lead with this project.',
      ),
    );
    expect(
      data<{ comments: unknown[] }>(cli(dir, 'comments', 'list', '--file', B)).comments,
    ).toHaveLength(1);
    expect(
      data<{ comments: unknown[] }>(cli(dir, 'comments', 'list', '--file', A)).comments,
    ).toHaveLength(0);
  });
});

describe('KF-D1 "a stale insertion can paste text mid-sentence … suggestions whose text was already changed on disk stayed pending"', () => {
  const FIGURE =
    '\\begin{figure}[h]\n  \\centering\n  \\includegraphics[width=0.4\\linewidth]{figures/supp/curve_c}\n  \\caption{Queue length per hour.}\\label{fig:s-queue}\n\\end{figure}\n\n';
  const FINDINGS = 'src/sections/findings.tex';
  type Rev = {
    revisionId: string;
    status: string;
    conflictReason?: string;
    appliedReason?: string;
  };

  /** Propose ops the way an agent does: a JSON file with offsets into the current text. */
  function propose(
    dir: string,
    ops: Array<{ relPath: string; replacement: string; find?: string; after?: string }>,
    by = 'agent',
  ): string[] {
    const sourceOps = ops.map((op) => {
      const text = fs.readFileSync(path.join(dir, op.relPath), 'utf8');
      if (op.after !== undefined) {
        const at = text.indexOf(op.after) + op.after.length;
        return {
          relPath: op.relPath,
          from: at,
          to: at,
          expectedOriginal: '',
          replacement: op.replacement,
          kind: 'insert',
        };
      }
      const at = text.indexOf(op.find!);
      return {
        relPath: op.relPath,
        from: at,
        to: at + op.find!.length,
        expectedOriginal: op.find!,
        replacement: op.replacement,
      };
    });
    const file = path.join(dir, 'proposal.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        revisions: sourceOps.map((op) => ({ sourceOps: [op], explanation: 'x' })),
      }),
    );
    return data<{ revisions: Rev[] }>(
      cli(dir, 'revisions', 'propose', '--file', file, '--author', by),
    ).revisions.map((r) => r.revisionId);
  }
  const accept = (dir: string, ...ids: string[]) =>
    cli(dir, 'revisions', 'accept', ...ids, '--human-confirm');
  const listed = (dir: string) =>
    new Map(
      data<{ revisions: Rev[] }>(cli(dir, 'revisions', 'list')).revisions.map((r) => [
        r.revisionId,
        r,
      ]),
    );
  const read = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel), 'utf8');
  const AFTER_FIRST_FIGURE = '\\label{fig:s-time}\n\\end{figure}\n\n';

  it('v1: a figure insertion after text above it changed lands after the figure it follows, not mid-sentence', () => {
    const dir = project({ init: true });
    const [id] = propose(dir, [{ relPath: SUPP, after: AFTER_FIRST_FIGURE, replacement: FIGURE }]);
    edit(dir, SUPP, (t) =>
      t.replace(
        'Assembly time per station for each layout.',
        'Mean assembly time per station, for each of the two layouts.',
      ),
    );
    data(accept(dir, id!));
    const text = read(dir, SUPP);
    expect(text).toContain(`${AFTER_FIRST_FIGURE}${FIGURE}\\begin{figure}[h]`);
    expect(text).toContain('Mean assembly time per station, for each of the two layouts.}');
    expect(text.split('fig:s-queue')).toHaveLength(2);
  });

  it('v2: a figure already added by hand at that spot is not added a second time', () => {
    const dir = project({ init: true });
    const [id] = propose(dir, [{ relPath: SUPP, after: AFTER_FIRST_FIGURE, replacement: FIGURE }]);
    edit(dir, SUPP, (t) => t.replace(AFTER_FIRST_FIGURE, `${AFTER_FIRST_FIGURE}${FIGURE}`));
    const before = read(dir, SUPP);
    const res = accept(dir, id!);
    expect(res.status).not.toBe(0);
    expect(res.json.error?.message).toContain(id!);
    expect(read(dir, SUPP)).toBe(before);
    // Already in the file: its own status, to close, not a conflict (KF D25).
    expect(res.json.error?.code).toBe('REVISION_ALREADY_APPLIED');
    expect(listed(dir).get(id!)).toMatchObject({ status: 'already_applied' });
    expect(listed(dir).get(id!)!.appliedReason).toMatch(/already/i);
  });

  it('v3: a sentence inserted after a sentence that has since been reworded is not pasted', () => {
    const dir = project({ init: true });
    const [id] = propose(dir, [
      {
        relPath: FINDINGS,
        after: 'the slowest station (Supplementary Figure S1).',
        replacement: ' The gain held over all shifts.',
      },
    ]);
    edit(dir, FINDINGS, (t) =>
      t.replace(
        'The second layout shortened the slowest station (Supplementary Figure S1).',
        'With the second layout, the slowest station got faster (Figure S1).',
      ),
    );
    const before = read(dir, FINDINGS);
    const res = accept(dir, id!);
    expect(res.status).not.toBe(0);
    expect(read(dir, FINDINGS)).toBe(before);
    expect(listed(dir).get(id!)).toMatchObject({ status: 'conflicting' });
    expect(listed(dir).get(id!)!.conflictReason).toMatch(/changed/i);
  });

  it('v4: suggestions whose text was changed on disk are listed as conflicting, with a reason, before anyone accepts', () => {
    const dir = project({ init: true });
    const [a, b, untouched] = propose(dir, [
      { relPath: FINDINGS, find: 'shortened', replacement: 'cut' },
      { relPath: SUPP, find: 'Error rate by shift.', replacement: 'Errors by shift.' },
      { relPath: SUPP, find: 'Timing settings.', replacement: 'Timing parameters.' },
    ]);
    edit(dir, FINDINGS, (t) => t.replace('shortened', 'reduced'));
    edit(dir, SUPP, (t) => t.replace('Error rate by shift.', 'Error rate for each shift.'));
    const list = listed(dir);
    expect([list.get(a!)?.status, list.get(b!)?.status, list.get(untouched!)?.status]).toEqual([
      'conflicting',
      'conflicting',
      'pending',
    ]);
    expect(list.get(a!)!.conflictReason).toBeTruthy();
    const status = data<{ counts: { revisionsPending: number; revisionsConflicting: number } }>(
      cli(dir, 'status'),
    );
    expect(status.counts).toMatchObject({ revisionsPending: 1, revisionsConflicting: 2 });
    const res = accept(dir, a!);
    expect(res.status).not.toBe(0);
    expect(res.json.error?.message).toMatch(/conflicting/i);
  });

  it('v5: suggestions in one file accepted one at a time all land, even after an earlier one changed the length', () => {
    const dir = project({ init: true });
    const [first, second, third] = propose(dir, [
      { relPath: FINDINGS, find: 'second layout', replacement: 'second, rebalanced layout' },
      { relPath: FINDINGS, find: 'Error rates by shift', replacement: 'Error rates per shift' },
      { relPath: FINDINGS, after: '\\cite{beta2020}.', replacement: ' Both effects held.' },
    ]);
    for (const id of [first, second, third]) data(accept(dir, id!));
    expect(read(dir, FINDINGS)).toBe(
      '\\section{Findings}\\label{sec:findings}\nThe second, rebalanced layout shortened the slowest station (Supplementary Figure S1).\nError rates per shift are reported in Supplementary Figure S2 \\cite{beta2020}. Both effects held.\n',
    );
  });

  it('v6: two suggestions in the same sentence, accepted one at a time from the end, both land', () => {
    const dir = project({ init: true });
    const [early, late] = propose(dir, [
      { relPath: FINDINGS, find: 'second', replacement: '2nd' },
      { relPath: FINDINGS, find: 'slowest', replacement: 'slowest single' },
    ]);
    data(accept(dir, late!));
    data(accept(dir, early!));
    expect(read(dir, FINDINGS)).toContain('The 2nd layout shortened the slowest single station');
  });

  it('v7: a suggestion on the same words as one just accepted becomes conflicting instead of staying pending', () => {
    const dir = project({ init: true });
    const [winner] = propose(dir, [
      { relPath: FINDINGS, find: 'shortened the slowest', replacement: 'sped up the slowest' },
    ]);
    // Another agent's: two of one agent's are refused (KF D131).
    const [loser] = propose(
      dir,
      [{ relPath: FINDINGS, find: 'slowest station', replacement: 'bottleneck station' }],
      'another-agent',
    );
    data(accept(dir, winner!));
    const after = listed(dir).get(loser!);
    expect(after).toMatchObject({ status: 'conflicting' });
    expect(after!.conflictReason).toMatch(/accepted/i);
    expect(read(dir, FINDINGS)).toContain('sped up the slowest station');
  });

  it('v8: an edit elsewhere in the file leaves suggestions pending, and they still accept', () => {
    const dir = project({ init: true });
    const [id] = propose(dir, [
      { relPath: SUPP, find: 'Timing settings.', replacement: 'Timing parameters.' },
    ]);
    edit(dir, SUPP, (t) =>
      t.replace(
        '\\section*{Supplementary Material}',
        '\\section*{Supplementary Material and Methods}',
      ),
    );
    expect(listed(dir).get(id!)).toMatchObject({ status: 'pending' });
    data(accept(dir, id!));
    expect(read(dir, SUPP)).toContain('\\caption{Timing parameters.}\\label{tab:s-settings}');
  });
});

describe('KF-D2 "the main PDF View shows and draws comments made on the supplement\'s PDF"', () => {
  const REVIEWER = { kind: 'human' as const, name: 'reviewer' };
  type Located = { commentId: string; location: { pdf?: Record<string, unknown> } };
  /** A stand-in PDF of the supplement recorded as a PalimTeX build. */
  function supplementBuild(dir: string) {
    const snapshot = captureSourceSnapshot(dir, { rootTex: SUPP });
    const compiled = path.join(dir, 'compiled', 'supplement.pdf');
    fs.mkdirSync(path.dirname(compiled), { recursive: true });
    fs.writeFileSync(compiled, '%PDF-1.4\n% supplement build\ntrailer\n<<>>\n%%EOF\n');
    const at = new Date().toISOString();
    return publishPdfBuild(dir, REVIEWER, {
      rootTex: 'supplement.tex',
      buildType: 'canonical',
      compiledAt: at,
      publishedAt: at,
      sourceSnapshotId: snapshot.manifest.snapshotId,
      sourceStateHash: snapshot.inventory.sourceStateHash,
      compileRootRelPath: 'src',
      sourceInventoryRootTex: snapshot.inventory.rootTex,
      sourceInputs: snapshot.inventory.inputs,
      pdfPath: compiled,
    });
  }
  function boxComment(dir: string, pdfPath: string, extra: { buildId?: string } = {}) {
    const { anchor } = anchorPdfSelectionToSource({
      projectRoot: dir,
      pdfPath,
      page: 1,
      rects: [{ x: 90, y: 120, w: 200, h: 14 }],
      isRegionSelection: true,
      pdfBuildHash: sha256(fs.readFileSync(pdfPath)),
      ...extra,
    });
    return createComment(dir, REVIEWER, {
      body: 'Regenerate this curve.',
      anchor: { kind: 'prebuilt', anchor: { ...anchor, anchorId: 'ANC-PENDING' } },
    }).commentId;
  }

  it("v1: a comment on the supplement's build lists that PDF and the supplement as its document", () => {
    const dir = project({ init: true });
    const build = supplementBuild(dir);
    const id = boxComment(dir, path.join(dir, ...build.artifacts.pdfRelPath!.split('/')), {
      buildId: build.buildId,
    });
    const listed = data<{ comments: Located[] }>(cli(dir, 'comments', 'list')).comments;
    expect(listed.find((c) => c.commentId === id)!.location.pdf).toMatchObject({
      relPath: build.artifacts.pdfRelPath,
      document: SUPP,
    });
  });

  it('v2: a comment on an exported PDF named after the supplement gets the supplement by that name', () => {
    const dir = project({ init: true });
    const exported = path.join(dir, 'exports', 'supplement_for_review.pdf');
    fs.mkdirSync(path.dirname(exported), { recursive: true });
    fs.writeFileSync(exported, '%PDF-1.4\n% exported\ntrailer\n<<>>\n%%EOF\n');
    const id = boxComment(dir, exported);
    const got = data<Located>(cli(dir, 'comments', 'get', id));
    expect(got.location.pdf).toMatchObject({
      relPath: 'exports/supplement_for_review.pdf',
      document: SUPP,
    });
  });

  it('v3: an older comment lists the document and PDF found for it once PDF View recorded them', () => {
    const dir = project({ init: true });
    const old = path.join(dir, 'rendered_supplementary', 'draft_v1.pdf');
    fs.mkdirSync(path.dirname(old), { recursive: true });
    fs.writeFileSync(old, '%PDF-1.4\n% old supplement\ntrailer\n<<>>\n%%EOF\n');
    const rects = [{ x: 90, y: 120, w: 200, h: 14 }];
    const pdf = { page: 2, rects, pdfBuildHash: sha256(fs.readFileSync(old)) };
    transact(dir, REVIEWER, () => [
      {
        type: 'comment.created',
        payload: {
          comment: {
            commentId: 'C001',
            anchor: {
              anchorId: 'ANC-0001',
              kind: 'pdf_only',
              historical: { pdf: { ...pdf, buildAssociation: 'legacy_unknown' } },
              current: { status: 'pdf_only', confidence: 0, pdf },
            },
            body: 'Older comment',
            author: REVIEWER,
            status: 'open',
            replies: [],
            linkedRevisionIds: [],
            conflictsWithCommentIds: [],
            createdAt: '2026-11-01T09:00:00.000Z',
            updatedAt: '2026-11-01T09:00:00.000Z',
          },
        },
      },
    ]);
    expect(data<Located>(cli(dir, 'comments', 'get', 'C001')).location.pdf).not.toHaveProperty(
      'document',
    );
    recordPdfCommentDocuments(dir, { kind: 'system', name: 'palimtex-pdf-view' });
    expect(data<Located>(cli(dir, 'comments', 'get', 'C001')).location.pdf).toMatchObject({
      relPath: 'rendered_supplementary/draft_v1.pdf',
      document: SUPP,
      page: 2,
    });
  });
});

describe('KF-D13 "a review agent\'s mock pass over the open comments: what it found hard in the CLI and skill"', () => {
  const FINDINGS = 'src/sections/findings.tex';
  const APPROACH = 'src/sections/approach.tex';
  const AGENT = ['--author', 'review-agent', '--actor-kind', 'agent'];
  const PERSON = { kind: 'human' as const, name: 'author' };

  /** The CLI with its environment changed (a time zone); stdout as printed. */
  function cliRun(dir: string, env: Record<string, string>, ...args: string[]) {
    const res = spawnSync(process.execPath, [CLI_BIN, '--project', dir, ...args], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { ...process.env, ...env },
    });
    return { status: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
  }
  /** The CLI without blocking the worker (it compiles). */
  function cliAsync(dir: string, ...args: string[]): Promise<CliResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [CLI_BIN, '--project', dir, ...args], {
        cwd: REPO_ROOT,
      });
      let stdout = '';
      child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
      child.on('error', reject);
      child.on('close', (code) => {
        try {
          resolve({ status: code ?? 1, json: JSON.parse(stdout.trim()) as CliResult['json'] });
        } catch {
          reject(new Error(`CLI produced no JSON (exit=${code}): ${stdout}`));
        }
      });
    });
  }
  /** A proposal file outside the project. */
  function proposalFile(body: unknown): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kf-proposal-'));
    tempDirs.push(dir);
    const file = path.join(dir, 'proposal.json');
    fs.writeFileSync(file, JSON.stringify(body));
    return file;
  }
  /** Every file in the project with its hash. */
  function filesOf(dir: string): Record<string, string> {
    const out: Record<string, string> = {};
    const walk = (rel: string) => {
      for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
        const child = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(child);
        else out[child] = sha256(fs.readFileSync(path.join(dir, child)));
      }
    };
    walk('');
    return out;
  }
  const textOf = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel), 'utf8');
  type Revision = {
    revisionId: string;
    roundId?: string;
    sourceOps: Array<{ from: number; to: number; line?: number } & Record<string, unknown>>;
    warnings?: Array<{ codePoint: string; name: string }>;
  };
  type Preview = {
    recorded: boolean;
    round: { roundId: string; name?: string; chosenBy: string } | null;
    revisions: Revision[];
    conflicts: Array<{ revisionIds: string[] }>;
    warnings: Array<{ revisionId: string; codePoint: string; line?: number }>;
    verify?: {
      ok: boolean;
      findings: Finding[];
      summary: { shadowCompile?: { ok: boolean; latexErrors?: string[] } };
    };
  };
  function propose(dir: string, body: unknown, ...extra: string[]) {
    return cli(
      dir,
      'revisions',
      'propose',
      '--agent',
      'review-agent',
      '--file',
      proposalFile(body),
      ...extra,
    );
  }

  it('v1: an agent passing --json (before or after the command) gets the same JSON envelope', () => {
    const dir = project({ init: true });
    for (const args of [
      ['--json', 'status'],
      ['status', '--json'],
      ['comments', 'list', '--open', '--json'],
      ['round', 'list', '--json', '--pretty'],
    ]) {
      const res = cli(dir, ...args);
      expect(res.status, args.join(' ')).toBe(0);
      expect(res.json.ok).toBe(true);
    }
    expect(data(cli(dir, 'round', 'list', '--json'))).toEqual(data(cli(dir, 'round', 'list')));
  });

  it('v2: the same comment saved twice, ranges 6 characters apart, is a duplicate naming both; a different one over it is not', () => {
    const dir = project({ init: true });
    const from = textOf(dir, FINDINGS).indexOf('shortened the slowest station');
    const add = (body: string, start: number, end: number) =>
      data<{ commentId: string }>(
        cli(
          dir,
          'comments',
          'add',
          '--file',
          FINDINGS,
          '--from',
          `${start}`,
          '--to',
          `${end}`,
          '--body',
          body,
        ),
      ).commentId;
    const first = add('Which layout is this?', from, from + 29);
    const again = add('Which layout is this? ', from + 6, from + 35);
    type Status = {
      conflicts: { overlappingComments: Array<{ kind: string; commentIds: string[] }> };
    };
    expect(data<Status>(cli(dir, 'status')).conflicts.overlappingComments).toEqual([
      expect.objectContaining({ kind: 'duplicate_comments', commentIds: [first, again] }),
    ]);
    const verify = data<{ findings: Finding[] }>(cli(dir, 'verify'));
    expect(verify.findings.filter((f) => f.code === 'DUPLICATE_COMMENTS')).toEqual([
      expect.objectContaining({ relPath: FINDINGS, details: { commentIds: [first, again] } }),
    ]);
    expect(codes(verify.findings)).not.toContain('OVERLAPPING_COMMENTS');
    // A comment asking something else over the same words still reads as a contradiction.
    const other = add('Name the second layout instead.', from + 10, from + 20);
    const kinds = data<Status>(cli(dir, 'status')).conflicts.overlappingComments.map((c) => [
      c.kind,
      ...c.commentIds,
    ]);
    expect(kinds).toEqual([
      ['duplicate_comments', first, again],
      ['contradictory_comments', first, other],
      ['contradictory_comments', again, other],
    ]);
  });

  it('v3: pending suggestions that add a no-break or zero-width space are flagged by status, verify and revisions list; keeping the original one is not', () => {
    const dir = project({ init: true });
    edit(dir, APPROACH, (text) => text.replace('one week', 'one\u00a0week'));
    const nbsp = propose(dir, {
      revisions: [
        {
          explanation: 'Reword',
          sourceOps: [
            {
              relPath: FINDINGS,
              expectedOriginal: 'shortened the slowest',
              replacement: 'shortened the\u00a0slowest here here',
            },
          ],
        },
      ],
    });
    expect(nbsp.status).toBe(0);
    for (const [original, replacement] of [
      ['Error rates', 'Error\u200brates'],
      ['one\u00a0week', 'two\u00a0weeks'],
    ]) {
      const rel = original === 'Error rates' ? FINDINGS : APPROACH;
      expect(
        propose(dir, {
          revisions: [
            {
              explanation: 'x',
              sourceOps: [{ relPath: rel, expectedOriginal: original, replacement }],
            },
          ],
        }).status,
      ).toBe(0);
    }
    type Warning = {
      kind: string;
      revisionId: string;
      codePoint: string;
      name: string;
      line?: number;
    };
    const status = data<{ revisionWarnings: Warning[] }>(cli(dir, 'status'));
    expect(
      status.revisionWarnings.map((w) => [
        w.kind,
        plain(w.revisionId),
        w.codePoint,
        w.name,
        w.line,
      ]),
    ).toEqual([
      ['invisible_characters', 'REV-001', 'U+00A0', 'NO-BREAK SPACE', 2],
      ['invisible_characters', 'REV-002', 'U+200B', 'ZERO WIDTH SPACE', 3],
    ]);
    const verify = data<{ findings: Finding[] }>(cli(dir, 'verify'));
    const invisible = verify.findings.filter((f) => f.code === 'INVISIBLE_CHARACTERS');
    expect(plainIds(invisible.map((f) => [f.relPath, f.details?.revisionId]))).toEqual([
      [FINDINGS, 'REV-001'],
      [FINDINGS, 'REV-002'],
    ]);
    const listed = data<{ revisions: Revision[] }>(cli(dir, 'revisions', 'list')).revisions;
    expect(listed.find((r) => plain(r.revisionId) === 'REV-001')?.warnings?.[0]).toMatchObject({
      codePoint: 'U+00A0',
      name: 'NO-BREAK SPACE',
    });
    expect(listed.find((r) => plain(r.revisionId) === 'REV-003')).not.toHaveProperty('warnings');
  });

  it('v4: propose --dry-run returns what would be recorded (offsets, lines, context, round, overlaps, warnings) and records nothing', () => {
    const dir = project({ init: true });
    data(cli(dir, 'round', 'start', '--name', 'Second pass'));
    data(cli(dir, 'status'));
    const theirs = {
      revisions: [
        {
          explanation: 'Pending',
          sourceOps: [
            {
              relPath: FINDINGS,
              expectedOriginal: 'slowest station',
              replacement: 'busiest station',
            },
          ],
        },
      ],
    };
    // Another agent's: a second one of its own there is refused (KF D131).
    expect(propose(dir, theirs, '--author', 'another-agent').status).toBe(0);
    const before = filesOf(dir);
    const draft = {
      revisions: [
        {
          explanation: 'Draft',
          sourceOps: [
            {
              relPath: FINDINGS,
              expectedOriginal: 'the slowest station',
              replacement: 'the\u00a0slowest station',
            },
            {
              relPath: APPROACH,
              expectedOriginal: '',
              replacement: ' Breaks were excluded.',
              contextPrefix: 'one week of regular shifts.',
            },
          ],
        },
      ],
    };
    const preview = data<Preview>(propose(dir, draft, '--dry-run', '--json'));
    const findings = textOf(dir, FINDINGS);
    const approach = textOf(dir, APPROACH);
    const insertAt =
      approach.indexOf('one week of regular shifts.') + 'one week of regular shifts.'.length;
    expect(plainIds(preview)).toMatchObject({
      recorded: false,
      round: { roundId: 'R001', name: 'Second pass', chosenBy: 'active' },
      conflicts: [expect.objectContaining({ revisionIds: ['REV-001', 'draft-1'] })],
      warnings: [expect.objectContaining({ revisionId: 'draft-1', codePoint: 'U+00A0', line: 2 })],
    });
    expect(preview.revisions[0]!.revisionId).toBe('draft-1');
    expect(preview.revisions[0]!.sourceOps).toEqual([
      expect.objectContaining({
        relPath: FINDINGS,
        from: findings.indexOf('the slowest station'),
        line: 2,
        contextPrefix: findings.slice(
          findings.indexOf('the slowest station') - 40,
          findings.indexOf('the slowest station'),
        ),
      }),
      expect.objectContaining({ relPath: APPROACH, from: insertAt, to: insertAt, line: 2 }),
    ]);
    // Nothing recorded: no events, no IDs, no files.
    expect(filesOf(dir)).toEqual(before);
    const validated = data<Preview>(
      cli(dir, 'revisions', 'validate', '--file', proposalFile(draft)),
    );
    const same = (w: Preview['warnings'][number]) => [w.revisionId, w.codePoint, w.line];
    expect(validated.warnings.map(same)).toEqual(preview.warnings.map(same));
    expect(filesOf(dir)).toEqual(before);
    const real = data<{ revisions: Revision[] }>(propose(dir, draft));
    expect(plain(real.revisions[0]!.revisionId)).toBe('REV-002');
  });

  it('v5: a dry run with --compile builds the draft in a scratch folder, reports its LaTeX errors, and leaves nothing behind', async () => {
    const dir = project({ init: true });
    data(cli(dir, 'status'));
    const before = filesOf(dir);
    const broken = await cliAsync(
      dir,
      'revisions',
      'propose',
      '--file',
      proposalFile({
        revisions: [
          {
            explanation: 'Typo',
            sourceOps: [
              {
                relPath: FINDINGS,
                expectedOriginal: 'The second layout',
                replacement: 'The \\secondlayout',
              },
            ],
          },
        ],
      }),
      '--dry-run',
      '--compile',
      '--root',
      MAIN,
    );
    const preview = data<Preview>(broken);
    expect(preview.verify?.ok).toBe(false);
    expect(preview.verify?.summary.shadowCompile?.ok).toBe(false);
    expect(preview.verify?.summary.shadowCompile?.latexErrors?.[0]).toContain(
      'Undefined control sequence',
    );
    expect(codes(preview.verify!.findings)).toContain('SHADOW_COMPILE_FAILED');
    const fine = data<Preview>(
      await cliAsync(
        dir,
        'revisions',
        'propose',
        '--file',
        proposalFile({
          revisions: [
            {
              explanation: 'Reword',
              sourceOps: [
                {
                  relPath: FINDINGS,
                  expectedOriginal: 'The second layout',
                  replacement: 'The newer layout',
                },
              ],
            },
          ],
        }),
        '--dry-run',
        '--compile',
        '--root',
        MAIN,
      ),
    );
    expect(fine.verify?.summary.shadowCompile?.ok).toBe(true);
    expect(filesOf(dir)).toEqual(before);
  });

  it('v6: a proposal with only the original text is placed; text found twice names each line and the field that resolves it; an insertion is placed by its context', () => {
    const dir = project({ init: true });
    const approach = textOf(dir, APPROACH);
    const placed = data<{ revisions: Revision[] }>(
      propose(dir, {
        revisions: [
          {
            explanation: 'Longer',
            sourceOps: [
              { relPath: APPROACH, expectedOriginal: 'one week', replacement: 'two weeks' },
            ],
          },
        ],
      }),
    );
    expect(placed.revisions[0]!.sourceOps[0]).toMatchObject({
      from: approach.indexOf('one week'),
      to: approach.indexOf('one week') + 8,
    });

    const twice = {
      relPath: FINDINGS,
      expectedOriginal: 'Supplementary Figure S',
      replacement: 'Supplementary Fig. S',
    };
    const ambiguous = propose(dir, {
      revisions: [{ explanation: 'Abbreviate', sourceOps: [twice] }],
    });
    expect(ambiguous.status).toBe(2);
    expect(ambiguous.json.error?.code).toBe('AMBIGUOUS_TARGET');
    expect(ambiguous.json.error?.message).toMatch(/line 2 .*line 3 /);
    expect(ambiguous.json.error?.message).toContain('contextSuffix');
    const findings = textOf(dir, FINDINGS);
    const second = data<{ revisions: Revision[] }>(
      propose(dir, {
        revisions: [{ explanation: 'Abbreviate', sourceOps: [{ ...twice, contextSuffix: '2' }] }],
      }),
    );
    expect(second.revisions[0]!.sourceOps[0]!.from).toBe(
      findings.lastIndexOf('Supplementary Figure S'),
    );

    const sentence = 'reported in Supplementary Figure S2 \\cite{beta2020}.';
    const inserted = data<{ revisions: Revision[] }>(
      propose(dir, {
        revisions: [
          {
            explanation: 'Add',
            sourceOps: [
              {
                relPath: FINDINGS,
                expectedOriginal: '',
                replacement: ' Night shifts were slower.',
                contextPrefix: sentence,
              },
            ],
          },
        ],
      }),
    );
    const at = findings.indexOf(sentence) + sentence.length;
    expect(inserted.revisions[0]!.sourceOps[0]).toMatchObject({
      from: at,
      to: at,
      expectedOriginal: '',
    });
    const nowhere = propose(dir, {
      revisions: [
        {
          explanation: 'Add',
          sourceOps: [{ relPath: FINDINGS, expectedOriginal: '', replacement: 'Lost.' }],
        },
      ],
    });
    expect(nowhere.json.error?.code).toBe('INSERTION_NEEDS_PLACE');
    expect(nowhere.json.error?.message).toContain('contextPrefix');

    const help = spawnSync(process.execPath, [CLI_BIN, 'revisions', 'propose', '--help'], {
      encoding: 'utf8',
    }).stdout;
    for (const words of ['--dry-run', 'expectedOriginal', 'contextPrefix', 'UTF-16'])
      expect(help).toContain(words);
  });

  it('v7: answered with no change needed: resolve and reopen say people only, and a reply leaves the comment open', () => {
    const dir = project({ init: true });
    for (const command of ['resolve', 'reopen']) {
      const help = spawnSync(process.execPath, [CLI_BIN, 'comments', command, '--help'], {
        encoding: 'utf8',
      }).stdout;
      expect(help).toMatch(/[Pp]eople only/);
      expect(help).toContain('comments reply');
    }
    const id = data<{ commentId: string }>(
      cli(
        dir,
        'comments',
        'add',
        '--file',
        FINDINGS,
        '--quote',
        'slowest station',
        '--body',
        'Is S1 the right figure?',
      ),
    ).commentId;
    const replied = data<{ status: string }>(
      cli(
        dir,
        'comments',
        'reply',
        id,
        '--body',
        'Yes: S1 is the station timing figure (supplement, fig:s-time).',
        ...AGENT,
      ),
    );
    expect(replied.status).toBe('open');
  });

  it('v8: stray empty rounds are listed with names, start times and contents; a proposal names the round it joined; an empty one can be completed', () => {
    const dir = project({ init: true });
    data(cli(dir, 'round', 'start'));
    data(cli(dir, 'round', 'start'));
    data(cli(dir, 'round', 'start', '--name', 'Second pass'));
    data(
      cli(
        dir,
        'comments',
        'add',
        '--file',
        FINDINGS,
        '--quote',
        'slowest station',
        '--body',
        'Name the station.',
      ),
    );
    type Round = {
      roundId: string;
      name?: string;
      startedAt: string;
      current: boolean;
      comments: number;
      revisions: number;
    };
    const rounds = () => data<{ activeRounds: Round[] }>(cli(dir, 'status')).activeRounds;
    expect(
      rounds().map((r) => [plain(r.roundId), r.name ?? null, r.current, r.comments, r.revisions]),
    ).toEqual([
      ['R001', null, false, 0, 0],
      ['R002', null, false, 0, 0],
      ['R003', 'Second pass', true, 1, 0],
    ]);
    expect(rounds()[0]!.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const op = { relPath: APPROACH, expectedOriginal: 'one week', replacement: 'two weeks' };
    const joined = data<{ round: Preview['round']; batch: { roundId?: string } }>(
      propose(dir, { revisions: [{ explanation: 'x', sourceOps: [op] }] }),
    );
    const [first, second, third] = rounds().map((r) => r.roundId) as [string, string, string];
    expect(joined.round).toMatchObject({
      roundId: third,
      name: 'Second pass',
      chosenBy: 'active',
    });
    // The stray empty round is closed; the current one stays current.
    expect(data<{ status: string }>(cli(dir, 'round', 'complete', '--id', first)).status).toBe(
      'completed',
    );
    expect(rounds().map((r) => [r.roundId, r.current])).toEqual([
      [second, false],
      [third, true],
    ]);
    // Once the current round is completed, a proposal that names none joins none, and says so.
    data(cli(dir, 'round', 'complete'));
    const none = data<{ round: Preview['round']; batch: { roundId?: string } }>(
      propose(dir, {
        revisions: [
          {
            explanation: 'x',
            sourceOps: [{ ...op, expectedOriginal: 'regular shifts', replacement: 'shifts' }],
          },
        ],
      }),
    );
    expect(none.round).toBeNull();
    expect(none.batch.roundId).toBeUndefined();
    const named = data<{ round: Preview['round'] }>(
      propose(dir, {
        roundId: second,
        revisions: [
          {
            explanation: 'x',
            sourceOps: [{ ...op, expectedOriginal: 'timed', replacement: 'clocked' }],
          },
        ],
      }),
    );
    expect(named.round).toMatchObject({ roundId: second, chosenBy: 'named' });
  });

  it('v9: context --comment prints the passage first and the anchor once', () => {
    const dir = project({ init: true });
    const id = data<{ commentId: string }>(
      cli(
        dir,
        'comments',
        'add',
        '--file',
        FINDINGS,
        '--quote',
        'slowest station',
        '--body',
        'Name the station.',
      ),
    ).commentId;
    const { stdout } = cliRun(dir, {}, 'context', '--comment', id);
    const bundle = JSON.parse(stdout) as { data: Record<string, unknown> };
    expect(Object.keys(bundle.data).slice(0, 3)).toEqual(['kind', 'dataPolicy', 'wrappedPassage']);
    expect(bundle.data.wrappedPassage).toContain('shortened the slowest station');
    expect(bundle.data.comment).not.toHaveProperty('anchor');
    expect(stdout.split('"anchorId"')).toHaveLength(2);
    expect(stdout.indexOf('wrappedPassage')).toBeLessThan(stdout.indexOf('"rebasedAnchor"'));
    const from = textOf(dir, FINDINGS).indexOf('slowest station');
    expect(bundle.data.rebasedAnchor).toMatchObject({ current: { relPath: FINDINGS, from } });
  });

  it('v10: times stay UTC and also give the local day the archive folders use, on both sides of midnight UTC', () => {
    const dir = project({ init: true });
    const late = '2026-12-02T00:30:00.000Z';
    const text = textOf(dir, FINDINGS);
    const from = text.indexOf('slowest station');
    // As 0.1 dated them.
    const said = [
      { type: 'round.started', at: late, payload: { roundId: 'R001', name: 'Second pass' } },
      {
        type: 'comment.created',
        at: late,
        payload: {
          comment: {
            commentId: 'C001',
            roundId: 'R001',
            anchor: {
              anchorId: 'ANC-0001',
              kind: 'source_range',
              historical: { relPath: FINDINGS, from, to: from + 15, quote: 'slowest station' },
              current: { relPath: FINDINGS, from, to: from + 15, status: 'valid', confidence: 1 },
            },
            body: 'Name the station.',
            author: PERSON,
            status: 'open',
            replies: [],
            linkedRevisionIds: [],
            conflictsWithCommentIds: [],
            createdAt: late,
            updatedAt: late,
          },
        },
      },
    ];
    writeAs01(dir, PERSON, () => said, 'single');
    // A build published at that time, archived by the local day of where PalimTeX ran.
    const previousTz = process.env.TZ;
    process.env.TZ = 'America/Los_Angeles';
    let build: ReturnType<typeof publishPdfBuild>;
    try {
      const snapshot = captureSourceSnapshot(dir, { rootTex: MAIN });
      const compiled = path.join(dir, 'compiled', 'article.pdf');
      fs.mkdirSync(path.dirname(compiled), { recursive: true });
      fs.writeFileSync(compiled, '%PDF-1.4\n% article build\ntrailer\n<<>>\n%%EOF\n');
      build = publishPdfBuild(dir, PERSON, {
        rootTex: MAIN,
        buildType: 'canonical',
        compiledAt: late,
        publishedAt: late,
        sourceSnapshotId: snapshot.manifest.snapshotId,
        sourceStateHash: snapshot.inventory.sourceStateHash,
        pdfPath: compiled,
      });
    } finally {
      if (previousTz === undefined) delete process.env.TZ;
      else process.env.TZ = previousTz;
    }
    expect(build.artifacts.pdfRelPath).toContain('/archive/2026-12-01/');

    type Dated = { localDates?: Record<string, string> };
    const read = (tz: string, ...args: string[]) => {
      const res = cliRun(dir, { TZ: tz }, ...args);
      return (JSON.parse(res.stdout) as { data: unknown }).data;
    };
    for (const [tz, day] of [
      ['America/Los_Angeles', '2026-12-01'],
      ['UTC', '2026-12-02'],
    ] as const) {
      const comment = read(tz, 'comments', 'get', 'C001') as { createdAt: string } & Dated;
      expect(comment.createdAt).toBe(late);
      expect(comment.localDates).toEqual({ createdAt: day, updatedAt: day });
      const round = (read(tz, 'round', 'list') as { rounds: Array<Dated> }).rounds[0]!;
      expect(round.localDates).toEqual({ startedAt: day });
      const built = (read(tz, 'pdf', 'history') as { builds: Array<{ build: Dated }> }).builds[0]!;
      expect(built.build.localDates).toMatchObject({ compiledAt: day, publishedAt: day });
    }
    // A suggestion's times too (made now: its day is today's where the CLI runs).
    const op = { relPath: APPROACH, expectedOriginal: 'one week', replacement: 'two weeks' };
    data(propose(dir, { revisions: [{ explanation: 'x', sourceOps: [op] }] }));
    const listed = (
      read('America/Los_Angeles', 'revisions', 'list') as {
        revisions: Array<{ createdAt: string } & Dated>;
      }
    ).revisions[0]!;
    const laDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(
      new Date(listed.createdAt),
    );
    expect(listed.localDates).toEqual({ createdAt: laDay, updatedAt: laDay });
    // East of UTC the evening before is already the next day.
    const evening = '2026-12-01T20:00:00.000Z';
    const round = { roundId: 'R002', name: 'Round 5' };
    const started = { type: 'round.started', at: evening, payload: round };
    writeAs01(dir, PERSON, () => [started], 'single');
    const tokyo = (
      read('Asia/Tokyo', 'status') as { activeRounds: Array<{ roundId: string } & Dated> }
    ).activeRounds;
    expect(tokyo.find((r) => r.roundId === 'R002')?.localDates).toEqual({
      startedAt: '2026-12-02',
    });
  });
});

/** Builds of a document whose fontspec is loaded only by an \input preamble (KF D15, D16, D23). */
const XELATEX_FIXTURE = fileURLToPath(
  new URL('../../../tests/fixtures/xelatex-preamble', import.meta.url),
);

/** The CLI without blocking the worker (it compiles), with its environment changed if asked. */
function cliAsyncEnv(dir: string, env: Record<string, string>, ...args: string[]) {
  return new Promise<CliResult>((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_BIN, '--project', dir, ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code) => {
      try {
        resolve({ status: code ?? 1, json: JSON.parse(stdout.trim()) as CliResult['json'] });
      } catch {
        reject(new Error(`CLI produced no JSON (exit=${code}): ${stdout}${stderr}`));
      }
    });
  });
}
const cliBuild = (dir: string, ...args: string[]) => cliAsyncEnv(dir, {}, ...args);

/** A fresh, set-up copy of the xelatex-preamble project. */
function xelatexProject(change?: (dir: string) => void): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kf-xe-'));
  tempDirs.push(dir);
  fs.cpSync(XELATEX_FIXTURE, dir, { recursive: true });
  change?.(dir);
  data(cli(dir, 'init', '--root', 'main.tex'));
  return dir;
}

/** A proposal JSON file outside the project. */
function proposalJson(body: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kf-proposal-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'proposal.json');
  fs.writeFileSync(file, JSON.stringify(body));
  return file;
}

interface EngineReport {
  ok: boolean;
  engine: string;
  engineSource: string;
  engineReason: string;
  command: string[];
  engineRetry?: { from: string; to: string; reason: string };
  latexErrors?: string[];
  warningsSummary?: string;
  pdfPath?: string;
  buildId?: string;
}
type VerifyData = {
  ok: boolean;
  findings: Finding[];
  summary: { shadowCompile?: EngineReport & { ran: boolean } };
};

const FONTSPEC_LINES =
  '\\usepackage{fontspec}\n\\setmainfont{texgyretermes-regular.otf}[\n  BoldFont = texgyretermes-bold.otf,\n  ItalicFont = texgyretermes-italic.otf,\n  BoldItalicFont = texgyretermes-bolditalic.otf]\n';

describe('KF-D15 "Engine detection misses fontspec loaded through \\input"', () => {
  it('original: render --mode canonical and verify --compile run xelatex for a preamble \\input by the root', async () => {
    const dir = xelatexProject();
    const render = data<EngineReport>(await cliBuild(dir, 'render', '--mode', 'canonical'));
    expect(render.ok).toBe(true);
    expect(render.engine).toBe('xelatex');
    expect(render.engineSource).toBe('packages');
    expect(render.engineReason).toMatch(/fontspec.*preamble\.tex/);
    expect(render.command).toContain('-xelatex');
    expect(render.command).not.toContain('-pdf');
    const verify = data<VerifyData>(await cliBuild(dir, 'verify', '--compile'));
    expect(verify.summary.shadowCompile).toMatchObject({
      ok: true,
      engine: 'xelatex',
      engineSource: 'packages',
    });
    expect(verify.summary.shadowCompile?.command).toContain('-xelatex');
    // The build's record says which engine built it and how it was chosen.
    const info = data<{ build: { engine?: string; engineSource?: string; command?: string[] } }>(
      cli(dir, 'pdf', 'info', render.buildId!),
    );
    expect(info.build).toMatchObject({ engine: 'xelatex', engineSource: 'packages' });
    expect(info.build.command).toContain('-xelatex');
    const history = data<{ builds: Array<{ build: { engine?: string } }> }>(
      cli(dir, 'pdf', 'history'),
    );
    expect(history.builds[0]!.build.engine).toBe('xelatex');
  });

  it('v1: % !TEX program and % !TEX TS-program magic comments choose the engine', async () => {
    for (const comment of ['% !TEX program = xelatex', '% !TEX TS-program = xelatex']) {
      const dir = xelatexProject((d) => {
        const main = path.join(d, 'main.tex');
        fs.writeFileSync(main, `${comment}\n${fs.readFileSync(main, 'utf8')}`);
      });
      const render = data<EngineReport>(await cliBuild(dir, 'render', '--mode', 'canonical'));
      expect(render, comment).toMatchObject({
        ok: true,
        engine: 'xelatex',
        engineSource: 'magic-comment',
      });
      expect(render.engineReason).toContain('main.tex');
    }
  });

  it('v2: a .latexmkrc with $pdf_mode = 5 in the compile folder chooses xelatex', async () => {
    const dir = xelatexProject((d) =>
      fs.writeFileSync(path.join(d, '.latexmkrc'), '$pdf_mode = 5;\n'),
    );
    const render = data<EngineReport>(await cliBuild(dir, 'render', '--mode', 'canonical'));
    expect(render).toMatchObject({ ok: true, engine: 'xelatex', engineSource: 'latexmkrc' });
    expect(render.engineReason).toContain('.latexmkrc');
  });

  it('v3: the per-root engine in palimtex/config.json, set with roots engine', async () => {
    const dir = xelatexProject();
    expect(data(cli(dir, 'roots', 'engine', 'main.tex', 'xelatex'))).toMatchObject({
      path: 'main.tex',
      engine: 'xelatex',
    });
    const render = data<EngineReport>(await cliBuild(dir, 'render', '--mode', 'canonical'));
    expect(render).toMatchObject({ ok: true, engine: 'xelatex', engineSource: 'config' });
    expect(cli(dir, 'roots', 'engine', 'main.tex', 'context').status).not.toBe(0);
    expect(data(cli(dir, 'roots', 'engine', 'main.tex', 'auto'))).not.toHaveProperty('engine');
  });

  it("v4: --engine pdflatex hits fontspec's fatal error, retries once with xelatex and says so", async () => {
    const dir = xelatexProject();
    const render = data<EngineReport>(
      await cliBuild(dir, 'render', '--mode', 'canonical', '--engine', 'pdflatex'),
    );
    expect(render.ok).toBe(true);
    expect(render.engine).toBe('xelatex');
    expect(render.engineSource).toBe('option');
    expect(render.engineRetry).toMatchObject({ from: 'pdflatex', to: 'xelatex' });
    expect(render.engineRetry!.reason).toMatch(/fontspec/);
    expect(render.warningsSummary).toMatch(/retried with xelatex/i);
    const verify = data<VerifyData>(
      await cliBuild(dir, 'verify', '--compile', '--engine', 'pdflatex'),
    );
    expect(verify.summary.shadowCompile).toMatchObject({
      ok: true,
      engine: 'xelatex',
      engineRetry: { from: 'pdflatex', to: 'xelatex' },
    });
    expect(verify.findings.map((f) => f.code)).toContain('ENGINE_RETRIED');
  });

  it('v5: an explicit --engine wins over the document, for render and verify', async () => {
    const dir = xelatexProject();
    const render = data<EngineReport>(
      await cliBuild(dir, 'render', '--mode', 'canonical', '--engine', 'xelatex'),
    );
    expect(render).toMatchObject({ ok: true, engine: 'xelatex', engineSource: 'option' });
    const verify = data<VerifyData>(
      await cliBuild(dir, 'verify', '--compile', '--engine', 'xelatex'),
    );
    expect(verify.summary.shadowCompile).toMatchObject({
      engine: 'xelatex',
      engineSource: 'option',
    });
    expect((await cliBuild(dir, 'verify', '--compile', '--engine', 'tex')).status).not.toBe(0);
  });

  it('v6: the fixture builds in every mode with engine auto: proposed with a pending suggestion, redline, verify --batch and the dry run', async () => {
    const dir = xelatexProject();
    const op = {
      relPath: 'sections/overview.tex',
      expectedOriginal: 'rose steadily',
      replacement: 'climbed steadily',
    };
    const dry = data<{ verify: VerifyData }>(
      await cliBuild(
        dir,
        'revisions',
        'propose',
        '--dry-run',
        '--compile',
        '--file',
        proposalJson({ revisions: [{ explanation: 'Wording', sourceOps: [op] }] }),
      ),
    );
    expect(dry.verify.summary.shadowCompile).toMatchObject({ ok: true, engine: 'xelatex' });
    const proposed = data<{ batch: { batchId: string } }>(
      cli(
        dir,
        'revisions',
        'propose',
        '--file',
        proposalJson({ revisions: [{ explanation: 'Wording', sourceOps: [op] }] }),
      ),
    );
    for (const mode of ['proposed', 'redline']) {
      const render = data<EngineReport>(await cliBuild(dir, 'render', '--mode', mode));
      expect(render, mode).toMatchObject({ ok: true, engine: 'xelatex', engineSource: 'packages' });
    }
    const verify = data<VerifyData>(
      await cliBuild(dir, 'verify', '--batch', proposed.batch.batchId, '--compile'),
    );
    expect(verify.summary.shadowCompile).toMatchObject({ ok: true, engine: 'xelatex' });
  });
});

describe('KF-D16 "The three build paths choose the engine differently"', () => {
  /** A copy whose preamble needs no XeTeX: fontspec's lines swapped for fontenc. */
  const pdflatexProject = () =>
    xelatexProject((d) => {
      const preamble = path.join(d, 'preamble.tex');
      fs.writeFileSync(
        preamble,
        fs.readFileSync(preamble, 'utf8').replace(FONTSPEC_LINES, '\\usepackage[T1]{fontenc}\n'),
      );
    });
  async function bothPaths(dir: string, batchId: string) {
    const verify = data<VerifyData>(await cliBuild(dir, 'verify', '--batch', batchId, '--compile'));
    const preview = data<EngineReport>(await cliBuild(dir, 'render', '--mode', 'proposed'));
    return { verify: verify.summary.shadowCompile!, preview };
  }

  it('original: a pending suggestion that adds fontspec to the root makes the Proposed preview pass, as it makes verify pass', async () => {
    const dir = pdflatexProject();
    const main = fs.readFileSync(path.join(dir, 'main.tex'), 'utf8');
    const proposed = data<{ batch: { batchId: string } }>(
      cli(
        dir,
        'revisions',
        'propose',
        '--file',
        proposalJson({
          revisions: [
            {
              explanation: 'Use system fonts',
              sourceOps: [
                {
                  relPath: 'main.tex',
                  expectedOriginal: '\\input{preamble}\n',
                  replacement: `\\input{preamble}\n${FONTSPEC_LINES}`,
                },
              ],
            },
          ],
        }),
      ),
    );
    expect(fs.readFileSync(path.join(dir, 'main.tex'), 'utf8')).toBe(main);
    const { verify, preview } = await bothPaths(dir, proposed.batch.batchId);
    expect(verify).toMatchObject({ ok: true, engine: 'xelatex', engineSource: 'packages' });
    expect(preview).toMatchObject({ ok: true, engine: 'xelatex', engineSource: 'packages' });
    // The Original (no suggestion applied) still builds with pdflatex.
    const original = data<EngineReport>(await cliBuild(dir, 'render', '--mode', 'canonical'));
    expect(original).toMatchObject({ ok: true, engine: 'pdflatex', engineSource: 'default' });
  });

  it('v1: a pending suggestion that adds fontspec to the \\input preamble: both paths choose xelatex', async () => {
    const dir = pdflatexProject();
    const proposed = data<{ batch: { batchId: string } }>(
      cli(
        dir,
        'revisions',
        'propose',
        '--file',
        proposalJson({
          revisions: [
            {
              explanation: 'Use system fonts',
              sourceOps: [
                {
                  relPath: 'preamble.tex',
                  expectedOriginal: '\\usepackage[T1]{fontenc}\n',
                  replacement: FONTSPEC_LINES,
                },
              ],
            },
          ],
        }),
      ),
    );
    const { verify, preview } = await bothPaths(dir, proposed.batch.batchId);
    expect(verify).toMatchObject({ ok: true, engine: 'xelatex' });
    expect(preview).toMatchObject({ ok: true, engine: 'xelatex' });
    expect(preview.engineReason).toEqual(verify.engineReason);
  });

  it('v2: a pending suggestion that removes fontspec: both paths choose pdflatex', async () => {
    const dir = xelatexProject();
    const proposed = data<{ batch: { batchId: string } }>(
      cli(
        dir,
        'revisions',
        'propose',
        '--file',
        proposalJson({
          revisions: [
            {
              explanation: 'Back to the default fonts',
              sourceOps: [
                {
                  relPath: 'preamble.tex',
                  expectedOriginal: FONTSPEC_LINES,
                  replacement: '\\usepackage[T1]{fontenc}\n',
                },
              ],
            },
          ],
        }),
      ),
    );
    const { verify, preview } = await bothPaths(dir, proposed.batch.batchId);
    expect(verify).toMatchObject({ ok: true, engine: 'pdflatex', engineSource: 'default' });
    expect(preview).toMatchObject({ ok: true, engine: 'pdflatex', engineSource: 'default' });
  });
});

describe('KF-D23 "Give agents the same view"', () => {
  const SECTION = 'sections/overview.tex';
  const SPRING = 'The reading room opened in early spring.';
  const WEEKEND = 'Weekend loans rose steadily through the summer months.';
  /** A suggestion replacing `find` in the section, as a revision proposal file's entry. */
  const change = (find: string, replacement: string) => ({
    revisions: [
      {
        explanation: `Reword: ${find}`,
        sourceOps: [{ relPath: SECTION, expectedOriginal: find, replacement }],
      },
    ],
  });
  /** One proposal recorded as its own batch. */
  function propose(dir: string, find: string, replacement: string) {
    return data<{ batch: { batchId: string }; revisions: Array<{ revisionId: string }> }>(
      cli(dir, 'revisions', 'propose', '--file', proposalJson(change(find, replacement))),
    );
  }
  /** The words on a PDF's pages, spaces collapsed. */
  const pdfWords = (pdf: string) =>
    spawnSync('pdftotext', [pdf, '-'], { encoding: 'utf8' }).stdout.replace(/\s+/g, ' ');
  /** Every file in the project and its hash: what "the project is unchanged" compares. */
  function projectFiles(dir: string): Record<string, string> {
    const files: Record<string, string> = {};
    for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = path.join(entry.parentPath, entry.name);
      files[path.relative(dir, file)] = sha256(fs.readFileSync(file));
    }
    return files;
  }
  function outside(name: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kf-out-'));
    tempDirs.push(dir);
    return path.join(dir, name);
  }
  type Rendered = EngineReport & {
    pdfPath: string;
    synctexPath?: string;
    proposalScope?: {
      batchId?: string;
      revisionIds: string[];
      draft?: boolean;
      alreadyAppliedRevisionIds?: string[];
    };
  };

  it('original: revisions propose --dry-run --render <out.pdf> builds the draft as PDF View would, writes its PDF and SyncTeX there, and changes nothing in the project', async () => {
    const dir = xelatexProject();
    const before = projectFiles(dir);
    const out = outside('draft.pdf');
    const preview = data<{ render: Rendered }>(
      await cliBuild(
        dir,
        'revisions',
        'propose',
        '--dry-run',
        '--file',
        proposalJson(change(SPRING, 'The reading room opened on a wet April morning.')),
        '--render',
        out,
      ),
    );
    expect(preview.render).toMatchObject({
      ok: true,
      engine: 'xelatex',
      engineSource: 'packages',
      pdfPath: out,
      synctexPath: out.replace(/\.pdf$/, '.synctex.gz'),
      proposalScope: { draft: true },
    });
    expect(preview.render.buildId).toBeUndefined();
    expect(fs.existsSync(out.replace(/\.pdf$/, '.synctex.gz'))).toBe(true);
    const words = pdfWords(out);
    expect(words).toContain('opened on a wet April morning');
    expect(words).not.toContain('opened in early spring');
    // Nothing recorded, no file of the project changed or added.
    expect(projectFiles(dir)).toEqual(before);
    expect(data<{ builds: unknown[] }>(cli(dir, 'pdf', 'history')).builds).toEqual([]);
  });

  it("v1: --render with --mode redline builds the draft's Redline: the old words struck, the new ones added", async () => {
    const dir = xelatexProject();
    const before = projectFiles(dir);
    const out = outside('draft-redline.pdf');
    const preview = data<{ render: Rendered }>(
      await cliBuild(
        dir,
        'revisions',
        'propose',
        '--dry-run',
        '--file',
        proposalJson(change(WEEKEND, 'Weekend loans doubled over the summer.')),
        '--render',
        out,
        '--mode',
        'redline',
      ),
    );
    expect(preview.render).toMatchObject({ ok: true, mode: 'redline', pdfPath: out });
    const words = pdfWords(out);
    // latexdiff's wavy underline comes out of pdftotext as colons between the added words.
    expect(words).toMatch(/doubled\W+over\W+the\W+summer/);
    expect(words).toContain('rose steadily');
    expect(projectFiles(dir)).toEqual(before);
  });

  it('v2: render --mode proposed --batch <id> builds only that batch on the Original text, unrecorded, and the Proposed PDF stays the latest', async () => {
    const dir = xelatexProject();
    const first = propose(dir, SPRING, 'The reading room opened on a wet April morning.');
    propose(dir, WEEKEND, 'Weekend loans doubled over the summer.');
    const proposed = data<Rendered>(await cliBuild(dir, 'render', '--mode', 'proposed'));
    expect(pdfWords(proposed.pdfPath)).toContain('doubled over the summer');
    const history = () => data<{ builds: unknown[] }>(cli(dir, 'pdf', 'history')).builds;
    const recorded = history();

    const scoped = data<Rendered>(
      await cliBuild(dir, 'render', '--mode', 'proposed', '--batch', first.batch.batchId),
    );
    expect(scoped).toMatchObject({
      ok: true,
      engine: 'xelatex',
      proposalScope: {
        batchId: first.batch.batchId,
        revisionIds: [first.revisions[0]!.revisionId],
      },
    });
    expect(scoped.buildId).toBeUndefined();
    expect(scoped.pdfPath).toContain(`${path.sep}scoped${path.sep}`);
    const words = pdfWords(scoped.pdfPath);
    expect(words).toContain('opened on a wet April morning');
    expect(words).toContain('rose steadily through the summer months');
    expect(words).not.toContain('doubled');
    // Nothing recorded: the Proposed PDF built before is still the latest, and still on disk.
    expect(history()).toEqual(recorded);
    expect(pdfWords(proposed.pdfPath)).toContain('doubled over the summer');
  });

  it("v3: render --mode redline --revisions <id> --out <file> writes only that suggestion's Redline there, with its SyncTeX, and nothing in the render folder", async () => {
    const dir = xelatexProject();
    propose(dir, SPRING, 'The reading room opened on a wet April morning.');
    const second = propose(dir, WEEKEND, 'Weekend loans doubled over the summer.');
    const before = projectFiles(dir);
    const out = outside('one-suggestion.pdf');
    const redline = data<Rendered>(
      await cliBuild(
        dir,
        'render',
        '--mode',
        'redline',
        '--revisions',
        second.revisions[0]!.revisionId,
        '--out',
        out,
      ),
    );
    expect(redline).toMatchObject({
      ok: true,
      mode: 'redline',
      pdfPath: out,
      proposalScope: { revisionIds: [second.revisions[0]!.revisionId] },
    });
    expect(fs.existsSync(out.replace(/\.pdf$/, '.synctex.gz'))).toBe(true);
    const words = pdfWords(out);
    // latexdiff's wavy underline comes out of pdftotext as colons between the added words.
    expect(words).toMatch(/doubled\W+over\W+the\W+summer/);
    expect(words).toContain('rose steadily');
    expect(words).not.toContain('April');
    expect(projectFiles(dir)).toEqual(before);
  });

  it('v4: what cannot be built says why: the Original of a batch, an unknown batch, --mode without --render, --render without --dry-run', async () => {
    const dir = xelatexProject();
    const { batch } = propose(dir, SPRING, 'The reading room opened on a wet April morning.');
    const refused = (res: CliResult) => {
      expect(res.status).not.toBe(0);
      return res.json.error?.code;
    };
    expect(refused(cli(dir, 'render', '--mode', 'canonical', '--batch', batch.batchId))).toBe(
      'INVALID_OPTIONS',
    );
    expect(refused(cli(dir, 'render', '--mode', 'proposed', '--batch', 'BATCH-999'))).toBe(
      'BATCH_NOT_FOUND',
    );
    expect(refused(cli(dir, 'render', '--mode', 'proposed', '--revisions', 'REV-999'))).toBe(
      'REVISION_NOT_FOUND',
    );
    const file = proposalJson(change(WEEKEND, 'Weekend loans doubled over the summer.'));
    expect(
      refused(cli(dir, 'revisions', 'propose', '--dry-run', '--file', file, '--mode', 'redline')),
    ).toBe('INVALID_OPTIONS');
    expect(refused(cli(dir, 'revisions', 'propose', '--file', file, '--render', 'x.pdf'))).toBe(
      'INVALID_OPTIONS',
    );
    expect(
      refused(
        cli(
          dir,
          'revisions',
          'propose',
          '--dry-run',
          '--file',
          file,
          '--render',
          'x.pdf',
          '--engine',
          'context',
        ),
      ),
    ).toBe('INVALID_ENGINE');
    // Nothing was proposed by the refused commands.
    expect(data<{ revisions: unknown[] }>(cli(dir, 'revisions', 'list')).revisions).toHaveLength(1);
  });

  it("v5: --engine on verify --compile and on the dry run's --compile and --render", async () => {
    const dir = xelatexProject();
    const verify = data<VerifyData>(
      await cliBuild(dir, 'verify', '--compile', '--engine', 'lualatex'),
    );
    expect(verify.summary.shadowCompile).toMatchObject({
      ok: true,
      engine: 'lualatex',
      engineSource: 'option',
    });
    const out = outside('draft-lua.pdf');
    const preview = data<{ verify: VerifyData; render: Rendered }>(
      await cliBuild(
        dir,
        'revisions',
        'propose',
        '--dry-run',
        '--file',
        proposalJson(change(WEEKEND, 'Weekend loans doubled over the summer.')),
        '--compile',
        '--render',
        out,
        '--engine',
        'lualatex',
      ),
    );
    expect(preview.verify.summary.shadowCompile).toMatchObject({
      ok: true,
      engine: 'lualatex',
      engineSource: 'option',
    });
    expect(preview.render).toMatchObject({ ok: true, engine: 'lualatex', engineSource: 'option' });
  });

  it('v6: a suggestion of the batch already in the file is left out of its build and named; named alone, the build is refused with how to close it', async () => {
    const dir = xelatexProject();
    const both = data<{ batch: { batchId: string }; revisions: Array<{ revisionId: string }> }>(
      cli(
        dir,
        'revisions',
        'propose',
        '--file',
        proposalJson({
          revisions: [
            ...change(SPRING, 'The reading room opened on a wet April morning.').revisions,
            ...change(WEEKEND, 'Weekend loans doubled over the summer.').revisions,
          ],
        }),
      ),
    );
    const [april, doubled] = both.revisions.map((r) => r.revisionId);
    // The author types the second change in by hand; the next listing finds it in the file.
    edit(dir, SECTION, (t) => t.replace(WEEKEND, 'Weekend loans doubled over the summer.'));
    const listed = data<{ revisions: Array<{ revisionId: string; status: string }> }>(
      cli(dir, 'revisions', 'list'),
    ).revisions;
    expect(listed.find((r) => r.revisionId === doubled)?.status).toBe('already_applied');

    const scoped = data<Rendered>(
      await cliBuild(dir, 'render', '--mode', 'proposed', '--batch', both.batch.batchId),
    );
    expect(scoped.proposalScope).toEqual({
      batchId: both.batch.batchId,
      revisionIds: [april],
      alreadyAppliedRevisionIds: [doubled],
    });
    const words = pdfWords(scoped.pdfPath);
    expect(words).toContain('opened on a wet April morning');
    // In once, as typed: the build did not put it in again.
    expect(words.split('doubled over the summer')).toHaveLength(2);

    const alone = cli(dir, 'render', '--mode', 'redline', '--revisions', doubled!);
    expect(alone.status).not.toBe(0);
    expect(alone.json.error?.code).toBe('NO_PENDING_SUGGESTIONS');
    expect(alone.json.error?.message).toContain(`${doubled} is already in the file`);
  });

  // Since 2026-12-08 (project shape) rendered_pdfs is the render folder and palimtex/rendered the
  // older one.
  it('v7: render --help names the render folder PDF View shows (rendered_pdfs), not the older palimtex/rendered', () => {
    const help = spawnSync(process.execPath, [CLI_BIN, 'render', '--help'], {
      encoding: 'utf8',
    }).stdout;
    expect(help).not.toContain('palimtex/rendered');
    expect(help).toContain('rendered_pdfs');
    expect(help).toContain('renderDir');
  });
});

describe('KF-D19 "Archive dates mix UTC and local time"', () => {
  type Archived = {
    buildId: string;
    publishedAt: string;
    artifacts: { pdfRelPath: string; manifestRelPath: string };
    localDates: { publishedAt: string };
  };
  /** The main text's Original PDF rendered by the CLI run with `env`, as its record says. */
  async function archivedBuild(dir: string, env: Record<string, string>): Promise<Archived> {
    const render = data<{ buildId: string }>(
      await cliAsyncEnv(dir, env, 'render', '--mode', 'canonical', '--root', MAIN),
    );
    return data<{ build: Archived }>(await cliAsyncEnv(dir, env, 'pdf', 'info', render.buildId))
      .build;
  }
  /** The day (`YYYY-MM-DD`) and time (`HHMMSS`) of `at` in `zone`. */
  function clockIn(zone: string, at: string): { day: string; time: string } {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: zone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      })
        .formatToParts(new Date(at))
        .map((part) => [part.type, part.value]),
    );
    return {
      day: `${parts.year}-${parts.month}-${parts.day}`,
      time: `${parts.hour}${parts.minute}${parts.second}`,
    };
  }
  // Since 2026-12-08 (project shape) every build's PDF is filed in its day's folder of the build
  // archive (`palimtex/build/archive/<day>/<build>/manuscript.pdf`); no file name carries the time
  // any more, so the local day is what is checked, on the folder and on the record.
  const expectFiledAt = (build: Archived, { day }: { day: string; time: string }) => {
    const folder = `palimtex/build/archive/${day}/${build.buildId}`;
    expect(build.artifacts.manifestRelPath).toBe(`${folder}/manifest.json`);
    expect(build.artifacts.pdfRelPath).toBe(`${folder}/manuscript.pdf`);
    expect(build.localDates.publishedAt).toBe(day);
  };

  it("original: a render run with TZ set but empty (as VS Code may start its extension host) files the build on the computer's local day and time, as a run from the terminal does", async () => {
    const dir = project({ init: true });
    const zone = systemTimeZone();
    const build = await archivedBuild(dir, { TZ: '' });
    // Where the computer names no zone, Node's UTC stands.
    expectFiledAt(
      build,
      zone
        ? clockIn(zone, build.publishedAt)
        : { day: build.publishedAt.slice(0, 10), time: clockIn('UTC', build.publishedAt).time },
    );
  });

  it('v1: a zone set on purpose is the one used: TZ=Asia/Tokyo and TZ=UTC', async () => {
    for (const zone of ['Asia/Tokyo', 'UTC']) {
      const dir = project({ init: true });
      const build = await archivedBuild(dir, { TZ: zone });
      expectFiledAt(build, clockIn(zone, build.publishedAt));
    }
  });
});

describe('KF-D28 "An agent\'s follow-up question anchored inside the same sentence as the user\'s "delete" comment was reported as `contradictory_comments`"', () => {
  const FINDINGS = 'src/sections/findings.tex';
  const SENTENCE = 'The second layout shortened the slowest station (Supplementary Figure S1).';
  type Overlap = { kind: string; commentIds: string[]; message: string };

  function comment(dir: string, quote: string, body: string, ...who: string[]): string {
    return data<{ commentId: string }>(
      cli(dir, 'comments', 'add', '--file', FINDINGS, '--quote', quote, '--body', body, ...who),
    ).commentId;
  }
  const agent = (name = 'review-agent') => ['--author', name, '--actor-kind', 'agent'];
  const overlaps = (dir: string) =>
    data<{ conflicts: { overlappingComments: Overlap[] } }>(cli(dir, 'status')).conflicts
      .overlappingComments;
  const pairs = (dir: string) => overlaps(dir).map((c) => [c.kind, ...c.commentIds]);

  it('original: the agent question inside the person\'s "delete" comment is related in status and verify', () => {
    const dir = project({ init: true });
    const remove = comment(dir, SENTENCE, 'Delete this sentence.', '--author', 'author');
    const question = comment(
      dir,
      'the slowest station',
      'Which station was slowest before the change?',
      ...agent(),
    );
    const [found] = overlaps(dir);
    expect(found).toMatchObject({ kind: 'related_comments', commentIds: [remove, question] });
    expect(found!.message).toContain(`${question} (agent)`);
    const verify = data<{ findings: Array<Finding & { severity: string }> }>(
      cli(dir, 'verify', '--include-info'),
    );
    expect(verify.findings.filter((f) => f.code === 'RELATED_COMMENTS')).toEqual([
      expect.objectContaining({ severity: 'info', details: { commentIds: [remove, question] } }),
    ]);
    expect(codes(verify.findings)).not.toContain('OVERLAPPING_COMMENTS');
  });

  it('v1: an agent comment naming the person comment by ID, over a range that only overlaps it, is related', () => {
    const dir = project({ init: true });
    const remove = comment(dir, SENTENCE, 'Delete this sentence.', '--author', 'author');
    const followUp = comment(
      dir,
      'Figure S1).\nError rates by shift',
      `About ${remove}: the next sentence cites the same supplement; delete it too?`,
      ...agent(),
    );
    expect(pairs(dir)).toEqual([['related_comments', remove, followUp]]);
  });

  it("v2: two people's comments with different text over the same words stay contradictory", () => {
    const dir = project({ init: true });
    const remove = comment(dir, SENTENCE, 'Delete this sentence.', '--author', 'author');
    const keep = comment(dir, 'the slowest station', 'Keep this part.', '--author', 'colleague');
    expect(pairs(dir)).toEqual([['contradictory_comments', remove, keep]]);
  });

  it("v3: two agents' comments: one inside the other is related, a partial overlap stays contradictory", () => {
    const dir = project({ init: true });
    const wide = comment(dir, SENTENCE, 'This repeats the introduction.', ...agent());
    const inside = comment(dir, 'slowest station', 'Which station?', ...agent('second-agent'));
    const partial = comment(
      dir,
      'Figure S1).\nError rates',
      'Merge these two sentences.',
      ...agent('second-agent'),
    );
    expect(pairs(dir)).toEqual([
      ['related_comments', wide, inside],
      ['contradictory_comments', wide, partial],
    ]);
  });

  it('v4: the same text saved twice stays a duplicate, even when an agent saved it', () => {
    const dir = project({ init: true });
    const first = comment(dir, SENTENCE, 'Delete this sentence.', '--author', 'author');
    const again = comment(dir, 'the slowest station', 'delete this  sentence.', ...agent());
    expect(pairs(dir)).toEqual([['duplicate_comments', first, again]]);
  });
});

describe('KF-D29 "`comments list --open` printed 42 KB for 12 comments, because each anchor is repeated in historical, current and location"', () => {
  const FINDINGS = 'src/sections/findings.tex';
  const APPROACH = 'src/sections/approach.tex';
  const INTRO = 'src/sections/introduction.tex';
  const AGENT = ['--author', 'review-agent', '--actor-kind', 'agent'];
  type Brief = {
    id: string;
    status: string;
    author: string;
    file?: string;
    line?: number;
    page?: number;
    quote?: string;
    nearbyText?: string;
    body: string;
    replies: Array<{ author: string; body: string }>;
  };

  /** A box comment on a PDF exported outside PalimTeX: a page, no source file. */
  function pdfOnlyComment(dir: string, body: string) {
    const pdfPath = path.join(dir, 'exports', 'handout.pdf');
    fs.mkdirSync(path.dirname(pdfPath), { recursive: true });
    if (!fs.existsSync(pdfPath)) {
      fs.writeFileSync(pdfPath, '%PDF-1.4\n% exported elsewhere\ntrailer\n<<>>\n%%EOF\n');
    }
    const { anchor } = anchorPdfSelectionToSource({
      projectRoot: dir,
      pdfPath,
      page: 3,
      rects: [{ x: 180, y: 240, w: 40, h: 20 }],
      pdfBuildHash: sha256(fs.readFileSync(pdfPath)),
      nearbyText: 'Table 1. Timing settings.',
    });
    return createComment(
      dir,
      { kind: 'human', name: 'author' },
      { body, anchor: { kind: 'prebuilt', anchor: { ...anchor, anchorId: 'ANC-PENDING' } } },
    ).commentId;
  }
  function add(dir: string, file: string, quote: string, body: string, ...who: string[]) {
    return data<{ commentId: string }>(
      cli(dir, 'comments', 'add', '--file', file, '--quote', quote, '--body', body, ...who),
    ).commentId;
  }
  /**
   * Twelve open comments, as in the report: on the text, on a PDF, with replies (made in
   * process, as the views make them; the listing is what runs through the CLI).
   */
  function twelveComments(dir: string): string[] {
    const person = { kind: 'human' as const, name: 'human' };
    const onText = (file: string, quote: string, body: string) => {
      const from = fs.readFileSync(path.join(dir, file), 'utf8').indexOf(quote);
      return createComment(dir, person, {
        body,
        anchor: { relPath: file, from, to: from + quote.length },
      }).commentId;
    };
    const ids = [
      onText(INTRO, 'balance work across stations', 'Which stations?'),
      onText(INTRO, 'three station layouts', 'Name the layouts here.'),
      onText(INTRO, 'describes how they were timed', 'Too vague.'),
      onText(APPROACH, 'over one week of regular shifts', 'Why only one week?'),
      onText(APPROACH, 'Supplementary Table S1', 'Check the table number.'),
      onText(APPROACH, 'Timing setup.', 'Longer caption, please.'),
      onText(FINDINGS, 'shortened the slowest station', 'By how much?'),
      onText(FINDINGS, 'Error rates by shift', 'Which shifts?'),
      onText(FINDINGS, 'Supplementary Figure S2', 'Is this the right figure?'),
      pdfOnlyComment(dir, 'This table is hard to read.'),
      pdfOnlyComment(dir, 'Units are missing.'),
      pdfOnlyComment(dir, 'Move this to the supplement.'),
    ];
    for (const id of ids.slice(0, 4)) {
      replyComment(dir, { kind: 'agent', name: 'review-agent' }, id, `Looking into ${id}.`);
    }
    return ids;
  }
  const printed = (dir: string, ...args: string[]) => {
    const res = spawnSync(process.execPath, [CLI_BIN, '--project', dir, ...args], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    expect(res.status, res.stderr).toBe(0);
    return res.stdout;
  };

  it('original: --brief lists 12 open comments in a fraction of the size, with every listed field', () => {
    const dir = project({ init: true });
    const ids = twelveComments(dir);
    const full = printed(dir, 'comments', 'list', '--open');
    const brief = printed(dir, 'comments', 'list', '--open', '--brief');
    const listed = (JSON.parse(brief) as { data: { comments: Brief[] } }).data.comments;
    expect(listed.map((c) => c.id)).toEqual(ids);
    // The full listing repeats each anchor three times (14 853 bytes against 2 214 when measured).
    expect(brief.length).toBeLessThan(full.length / 4);
    for (const c of listed) {
      expect(Object.keys(c)).toEqual(
        expect.arrayContaining(['id', 'status', 'author', 'body', 'replies']),
      );
      expect(c.file ?? c.page).toBeDefined();
      expect(c.quote ?? c.nearbyText).toBeDefined();
    }
    expect(brief).not.toContain('historical');
    expect(brief).not.toContain('"current"');
    expect(listed[6]).toEqual({
      id: ids[6],
      shown: 'human · 7',
      status: 'open',
      author: 'human',
      file: FINDINGS,
      line: 2,
      quote: 'shortened the slowest station',
      body: 'By how much?',
      replies: [],
    });
  });

  it('v1: a reply is shown with its author and text', () => {
    const dir = project({ init: true });
    const id = add(dir, APPROACH, 'one week', 'Why only one week?', '--author', 'author');
    data(cli(dir, 'comments', 'reply', id, '--body', 'The second week was a holiday.', ...AGENT));
    const [listed] = data<{ comments: Brief[] }>(
      cli(dir, 'comments', 'list', '--open', '--brief'),
    ).comments;
    expect(listed).toMatchObject({
      id,
      author: 'author',
      replies: [{ author: 'review-agent', body: 'The second week was a holiday.' }],
    });
  });

  it('v2: a PDF-only comment has its page and no file', () => {
    const dir = project({ init: true });
    const id = pdfOnlyComment(dir, 'Units are missing.');
    const [listed] = data<{ comments: Brief[] }>(
      cli(dir, 'comments', 'list', '--open', '--brief'),
    ).comments;
    expect(listed).toEqual({
      id,
      shown: 'author · 1',
      status: 'open',
      author: 'author',
      page: 3,
      nearbyText: 'Table 1. Timing settings.',
      body: 'Units are missing.',
      replies: [],
    });
  });

  it('v2b: todos list takes --brief too', () => {
    const dir = project({ init: true });
    const text = fs.readFileSync(path.join(dir, APPROACH), 'utf8');
    const at = text.indexOf('one week');
    const todo = createComment(
      dir,
      { kind: 'human', name: 'author' },
      {
        body: 'Check the dates.',
        annotationKind: 'todo',
        todoType: 'verify',
        anchor: { relPath: APPROACH, from: at, to: at + 'one week'.length },
      },
    );
    const listed = data<{ todos: Array<Brief & { done: boolean; type: string }> }>(
      cli(dir, 'todos', 'list', '--brief'),
    ).todos;
    expect(listed).toEqual([
      expect.objectContaining({ id: todo.commentId, done: false, type: 'Verify', file: APPROACH }),
    ]);
    expect(JSON.stringify(listed)).not.toContain('historical');
  });

  /** Propose one op as an agent would, with these extra flags. */
  function propose(dir: string, json: Record<string, unknown>, ...flags: string[]) {
    const file = path.join(dir, 'proposal.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        ...json,
        revisions: [
          {
            explanation: 'Two weeks',
            sourceOps: [
              { relPath: APPROACH, expectedOriginal: 'one week', replacement: 'two weeks' },
            ],
          },
        ],
      }),
    );
    return data<{ batch: { batchId: string; provenance: { author: string; agentName?: string } } }>(
      cli(dir, 'revisions', 'propose', '--file', file, ...flags),
    );
  }
  const proposedBy = (dir: string) => {
    const { events } = readEventsOf(dir);
    return events.filter((e) => e.type === 'revision.proposed').map((e) => e.actor);
  };
  function readEventsOf(dir: string) {
    const lines = fs.readFileSync(ownFile(dir), 'utf8').split('\n').filter(Boolean);
    return { events: lines.map((l) => JSON.parse(l) as { type: string; actor: unknown }) };
  }

  it('v3: the author named in the proposal JSON is recorded as the agent', () => {
    const dir = project({ init: true });
    const res = propose(dir, { author: 'review-agent' });
    expect(res.batch.provenance).toMatchObject({
      author: 'review-agent',
      agentName: 'review-agent',
    });
    expect(proposedBy(dir)).toEqual([{ kind: 'agent', name: 'review-agent' }]);
  });

  it('v4: --author names the agent; without any, it is still "agent"', () => {
    const dir = project({ init: true });
    propose(dir, {}, '--author', 'review-agent');
    expect(proposedBy(dir)).toEqual([{ kind: 'agent', name: 'review-agent' }]);
    const other = project({ init: true });
    propose(other, {});
    expect(proposedBy(other)).toEqual([{ kind: 'agent', name: 'agent' }]);
  });

  it('v5: the flag beats the JSON, and --dry-run reports the same author', () => {
    const dir = project({ init: true });
    const file = path.join(dir, 'proposal.json');
    const res = propose(dir, { author: 'json-agent' }, '--author', 'flag-agent');
    expect(res.batch.provenance.author).toBe('flag-agent');
    expect(proposedBy(dir)).toEqual([{ kind: 'agent', name: 'flag-agent' }]);
    // The same words once more, in place of the first (KF D131).
    const again = ['--file', file, '--dry-run', '--replaces', full(dir, 'REV-001')];
    const dry = data<{ revisions: Array<{ batchId: string }>; author?: string }>(
      cli(dir, 'revisions', 'propose', ...again, '--author', 'flag-agent'),
    );
    expect(dry.author).toBe('flag-agent');
  });
});

describe('KF-D24 "accept the rest directly" … "The only way to do that was `batch accept --human-confirm --author <human>`, which records a human actor"', () => {
  const INTRO = 'src/sections/introduction.tex';
  const APPROACH = 'src/sections/approach.tex';
  const WORDS = 'accept the rest directly';
  const AS_AGENT = ['--actor-kind', 'agent', '--author', 'review-agent'];
  const DELEGATED = [...AS_AGENT, '--on-behalf-of', 'sam', '--instruction', WORDS];
  type Decided = {
    revision: {
      status: string;
      decision?: { outcome: string; actor: Record<string, string> };
    };
    decided?: string;
  };

  /** One batch of two wording suggestions, proposed as an agent proposes them. */
  function suggest(dir: string): { batchId: string; ids: string[] } {
    const file = path.join(dir, 'proposal.json');
    const op = (relPath: string, expectedOriginal: string, replacement: string) => ({
      sourceOps: [{ relPath, expectedOriginal, replacement }],
      explanation: `Say "${replacement}"`,
    });
    fs.writeFileSync(
      file,
      JSON.stringify({
        revisions: [
          op(INTRO, 'balance work across stations', 'spread work over stations'),
          op(APPROACH, 'one week of regular shifts', 'five regular shifts'),
        ],
      }),
    );
    const proposed = data<{ batch: { batchId: string }; revisions: Array<{ revisionId: string }> }>(
      cli(dir, 'revisions', 'propose', '--file', file, '--author', 'review-agent'),
    );
    return { batchId: proposed.batch.batchId, ids: proposed.revisions.map((r) => r.revisionId) };
  }
  const read = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel), 'utf8');
  const show = (dir: string, id: string) => data<Decided>(cli(dir, 'revisions', 'show', id));

  it('original: "accept the rest directly" accepts the batch as the agent on behalf of the person, quoted', () => {
    const dir = project({ init: true });
    const { batchId, ids } = suggest(dir);
    const accepted = data<{ acceptedRevisionIds: string[] }>(
      cli(dir, 'batch', 'accept', batchId, ...DELEGATED),
    );
    expect(accepted.acceptedRevisionIds).toEqual(ids);
    expect(read(dir, INTRO)).toContain('spread work over stations');
    expect(read(dir, APPROACH)).toContain('five regular shifts');
    const shown = show(dir, ids[0]!);
    expect(shown.revision.decision).toMatchObject({
      outcome: 'accepted',
      actor: { kind: 'agent', name: 'review-agent', onBehalfOf: 'sam', instruction: WORDS },
    });
    expect(shown.decided).toBe(`accepted by review-agent on behalf of sam: "${WORDS}"`);
    // History says the same.
    const hits = data<{ hits: Array<{ id: string; decided?: string }> }>(
      cli(dir, 'history', 'search', 'sam'),
    ).hits;
    expect(hits.filter((h) => ids.includes(h.id)).map((h) => h.decided)).toEqual([
      `accepted by review-agent on behalf of sam: "${WORDS}"`,
      `accepted by review-agent on behalf of sam: "${WORDS}"`,
    ]);
  });

  it('v1: without --instruction (or with an empty one) nothing is accepted', () => {
    const dir = project({ init: true });
    const { batchId } = suggest(dir);
    const before = read(dir, INTRO);
    for (const words of [[], ['--instruction', '  ']]) {
      const res = cli(
        dir,
        'batch',
        'accept',
        batchId,
        ...AS_AGENT,
        '--on-behalf-of',
        'sam',
        ...words,
      );
      expect(res.status).toBe(2);
      expect(res.json.error?.code).toBe('DELEGATION_INSTRUCTION_REQUIRED');
      expect(res.json.error?.message).toContain('--instruction');
    }
    expect(read(dir, INTRO)).toBe(before);
  });

  it('v2: without --on-behalf-of nothing is accepted; with neither, the agent is told both', () => {
    const dir = project({ init: true });
    const { ids } = suggest(dir);
    const before = read(dir, INTRO);
    const noPerson = cli(dir, 'revisions', 'accept', ids[0]!, ...AS_AGENT, '--instruction', WORDS);
    expect(noPerson.status).toBe(2);
    expect(noPerson.json.error?.code).toBe('DELEGATION_PERSON_REQUIRED');
    expect(noPerson.json.error?.message).toContain('--on-behalf-of');
    const neither = cli(dir, 'revisions', 'accept', ids[0]!, ...AS_AGENT);
    expect(neither.json.error?.code).toBe('HUMAN_APPROVAL_REQUIRED');
    expect(neither.json.error?.message).toContain('--on-behalf-of <person> --instruction');
    expect(read(dir, INTRO)).toBe(before);
  });

  it('v3: a project that turned delegated decisions off refuses them; the person still accepts', () => {
    const dir = project({ init: true });
    const { batchId, ids } = suggest(dir);
    const configPath = path.join(dir, 'palimtex', 'config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(
      configPath,
      JSON.stringify({ ...config, review: { delegatedDecisions: 'off' } }),
    );
    const refused = cli(dir, 'batch', 'accept', batchId, ...DELEGATED);
    expect(refused.status).toBe(2);
    expect(refused.json.error?.code).toBe('DELEGATED_DECISIONS_OFF');
    expect(refused.json.error?.message).toContain('sam');
    expect(cli(dir, 'revisions', 'reject', ids[1]!, ...DELEGATED).json.error?.code).toBe(
      'DELEGATED_DECISIONS_OFF',
    );
    data(cli(dir, 'batch', 'accept', batchId, '--human-confirm', '--author', 'sam'));
    expect(show(dir, ids[0]!).decided).toBe('accepted by sam');
  });

  it('v4: a delegated rejection is recorded as the agent on behalf of the person', () => {
    const dir = project({ init: true });
    const { ids } = suggest(dir);
    const before = read(dir, APPROACH);
    const said = 'drop the shifts one';
    data(
      cli(
        dir,
        'revisions',
        'reject',
        ids[1]!,
        ...AS_AGENT,
        '--on-behalf-of',
        'sam',
        '--instruction',
        said,
      ),
    );
    expect(show(dir, ids[1]!)).toMatchObject({
      revision: { status: 'rejected' },
      decided: `rejected by review-agent on behalf of sam: "${said}"`,
    });
    expect(read(dir, APPROACH)).toBe(before);
    expect(cli(dir, 'revisions', 'reject', ids[0]!, ...AS_AGENT).json.error?.code).toBe(
      'HUMAN_APPROVAL_REQUIRED',
    );
  });

  it("v5: --human-confirm --author is unchanged, and is a person's own: not with --actor-kind agent", () => {
    const dir = project({ init: true });
    const { batchId, ids } = suggest(dir);
    expect(cli(dir, 'batch', 'accept', batchId).json.error?.code).toBe('HUMAN_CONFIRM_REQUIRED');
    const mixed = cli(dir, 'batch', 'accept', batchId, '--human-confirm', ...DELEGATED);
    expect(mixed.status).toBe(2);
    expect(mixed.json.error?.code).toBe('INVALID_OPTIONS');
    expect(
      cli(dir, 'revisions', 'accept', ids[0]!, '--human-confirm', '--on-behalf-of', 'sam').json
        .error?.code,
    ).toBe('INVALID_DELEGATION');
    data(cli(dir, 'revisions', 'accept', ids[0]!, '--human-confirm', '--author', 'sam'));
    expect(show(dir, ids[0]!).revision.decision?.actor).toEqual({ kind: 'human', name: 'sam' });
    expect(show(dir, ids[0]!).decided).toBe('accepted by sam');
  });
});

describe('KF-D25 "The passage it inserts is already in …"', () => {
  const FINDINGS = 'src/sections/findings.tex';
  const AFTER = 'the slowest station (Supplementary Figure S1).';
  const PASSAGE = ' Station four gained the most, since it no longer waited for parts.';
  type Rev = {
    revisionId: string;
    status: string;
    appliedReason?: string;
    conflictReason?: string;
  };
  type Status = {
    counts: Record<string, number>;
    conflicts: { conflictingRevisions: unknown[] };
  };

  /** Suggestions as an agent proposes them: one revision per entry, each with its ops. */
  function suggest(
    dir: string,
    revisions: Array<
      Array<{ expectedOriginal: string; replacement: string; contextPrefix?: string }>
    >,
  ): string[] {
    const file = path.join(dir, 'proposal.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        revisions: revisions.map((ops) => ({
          sourceOps: ops.map((op) => ({ relPath: FINDINGS, ...op })),
          explanation: 'x',
        })),
      }),
    );
    return data<{ revisions: Rev[] }>(
      cli(dir, 'revisions', 'propose', '--file', file),
    ).revisions.map((r) => r.revisionId);
  }
  const insertPassage = { expectedOriginal: '', replacement: PASSAGE, contextPrefix: AFTER };
  const listed = (dir: string) =>
    new Map(
      data<{ revisions: Rev[] }>(cli(dir, 'revisions', 'list')).revisions.map((r) => [
        r.revisionId,
        r,
      ]),
    );
  const typeIn = (dir: string) =>
    edit(dir, FINDINGS, (t) => t.replace(AFTER, `${AFTER}${PASSAGE}`));

  it('original: a passage the person typed in makes it already_applied, not conflicting, and one step closes it', () => {
    const dir = project({ init: true });
    const [id] = suggest(dir, [[insertPassage]]);
    typeIn(dir);
    const rev = listed(dir).get(id!)!;
    expect(rev).toMatchObject({
      status: 'already_applied',
      appliedReason: `The passage it inserts is already in ${FINDINGS}.`,
    });
    expect(rev.conflictReason).toBeUndefined();
    const closed = data<Rev>(cli(dir, 'revisions', 'close', id!, '--author', 'sam'));
    expect(closed.status).toBe('closed_as_applied');
    expect(data<{ decided: string }>(cli(dir, 'revisions', 'show', id!)).decided).toBe(
      `closed as already applied by sam: The passage it inserts is already in ${FINDINGS}.`,
    );
    expect(listed(dir).has(id!)).toBe(false);
    expect(fs.readFileSync(path.join(dir, FINDINGS), 'utf8').split(PASSAGE.trim())).toHaveLength(2);
  });

  it('v1: a passage moved by the same suggestion stays pending', () => {
    const dir = project({ init: true });
    const moved = ' Error rates by shift are reported in Supplementary Figure S2 \\cite{beta2020}.';
    const [id] = suggest(dir, [
      [
        { expectedOriginal: moved.trimStart(), replacement: '' },
        { expectedOriginal: '', replacement: moved, contextPrefix: AFTER },
      ],
    ]);
    expect(listed(dir).get(id!)!.status).toBe('pending');
  });

  it('v2: a change made only in part is conflicting, saying so', () => {
    const dir = project({ init: true });
    const [id] = suggest(dir, [
      [insertPassage, { expectedOriginal: 'second layout', replacement: 'new layout' }],
    ]);
    typeIn(dir);
    expect(listed(dir).get(id!)).toMatchObject({ status: 'conflicting' });
    expect(listed(dir).get(id!)!.conflictReason).toMatch(/only part of it/i);
  });

  it('v3: status counts it as already applied, not as a conflict', () => {
    const dir = project({ init: true });
    const [applied, other] = suggest(dir, [
      [insertPassage],
      [{ expectedOriginal: 'second layout', replacement: 'new layout' }],
    ]);
    typeIn(dir);
    const status = data<Status>(cli(dir, 'status'));
    expect(status.counts).toMatchObject({
      revisionsPending: 1,
      revisionsConflicting: 0,
      revisionsAlreadyApplied: 1,
    });
    expect(status.conflicts.conflictingRevisions).toEqual([]);
    expect([...listed(dir).keys()]).toEqual([applied, other]);
  });

  it('v4: accepting the batch accepts the rest and names the one already in the file; accepting it alone is refused', () => {
    const dir = project({ init: true });
    const [applied, other] = suggest(dir, [
      [insertPassage],
      [{ expectedOriginal: 'second layout', replacement: 'new layout' }],
    ]);
    typeIn(dir);
    const batchId = data<{ revision: { batchId: string } }>(cli(dir, 'revisions', 'show', applied!))
      .revision.batchId;
    const alone = cli(dir, 'revisions', 'accept', applied!, '--human-confirm');
    expect(alone.json.error?.code).toBe('REVISION_ALREADY_APPLIED');
    expect(alone.json.error?.message).toContain('close');
    const accepted = data<{
      acceptedRevisionIds: string[];
      alreadyAppliedRevisionIds: string[];
      notice?: string;
    }>(cli(dir, 'batch', 'accept', batchId, '--human-confirm'));
    expect(accepted.acceptedRevisionIds).toEqual([other]);
    expect(accepted.alreadyAppliedRevisionIds).toEqual([applied]);
    expect(accepted.notice).toContain(`revisions close ${applied}`);
    const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    expect(text).toContain('new layout');
    expect(text.split(PASSAGE.trim())).toHaveLength(2);
    const nothingLeft = cli(dir, 'batch', 'accept', batchId, '--human-confirm');
    expect(nothingLeft.json.error?.code).toBe('NO_PENDING_REVISIONS');
    expect(nothingLeft.json.error?.message).toContain(`${applied} is already in the file`);
  });

  it('v5: taken out again, it is pending again, and closing it is refused', () => {
    const dir = project({ init: true });
    const [id] = suggest(dir, [[insertPassage]]);
    const original = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    typeIn(dir);
    expect(listed(dir).get(id!)!.status).toBe('already_applied');
    fs.writeFileSync(path.join(dir, FINDINGS), original);
    expect(listed(dir).get(id!)).toMatchObject({ status: 'pending' });
    expect(listed(dir).get(id!)!.appliedReason).toBeUndefined();
    const refused = cli(dir, 'revisions', 'close', id!);
    expect(refused.json.error?.code).toBe('REVISION_NOT_ALREADY_APPLIED');
  });
});

describe('KF-D26 "verify reports 17–19 MALFORMED_BLOCK errors in preamble.tex on a document that compiles"', () => {
  const PREAMBLE = 'src/preamble.tex';
  /** Definitions whose begin code opens an environment and whose end code closes it. */
  const DEFINITIONS = [
    '\\newenvironment{panel}{\\begin{minipage}{0.9\\linewidth}}{\\end{minipage}}',
    '',
    '\\newenvironment{factsheet}[1][Facts]{%',
    '  % tabularx in an environment: its command form, opened here {',
    '  \\par\\noindent',
    '  \\tabularx{\\linewidth}{@{}lX@{}}%',
    '  \\multicolumn{2}{l}{{\\scshape #1}}\\\\[2pt]',
    '}{%',
    '  % and closed here }',
    '  \\endtabularx',
    '  \\par',
    '}',
    '\\newenvironment{ledger}{\\begin{tabularx}{\\linewidth}{lX}}{\\end{tabularx}}',
    '\\newcommand{\\cardstart}[1]{%',
    '  \\begin{minipage}[t]{#1\\linewidth}%',
    '  \\raggedright',
    '}',
    '\\newcommand{\\cardend}{\\end{minipage}}',
    '\\renewenvironment{quote}',
    '  {\\begin{center}\\itshape}',
    '  {\\end{center}}',
    '\\NewDocumentEnvironment{sidenote}{O{Note}}{%',
    '  \\begin{minipage}{0.3\\linewidth}\\textbf{#1}: }',
    '  {\\end{minipage}}',
    '',
  ].join('\n');

  /** The main text with its preamble in a file of its own, pulled in by `\input`. */
  function withPreamble(definitions: string): string {
    const dir = project();
    fs.writeFileSync(
      path.join(dir, PREAMBLE),
      `% Layout helpers\n\\usepackage{tabularx}\n\n${definitions}`,
    );
    edit(dir, MAIN, (text) => text.replace('\\usepackage{amsmath}\n', '\\input{preamble}\n'));
    data(cli(dir, 'init', '--root', MAIN, '--supplement', SUPP));
    return dir;
  }
  type Report = { findings: Array<Finding & { severity: string; message: string }> };
  const malformed = (report: Report, severity = 'error') =>
    report.findings.filter((f) => f.code === 'MALFORMED_BLOCK' && f.severity === severity);

  it('original: definitions in an \\input preamble that open and close environments are not malformed', () => {
    const dir = withPreamble(DEFINITIONS);
    // Notices too: none in the preamble (they are listed only when asked, KF D42).
    const report = data<Report>(cli(dir, 'verify', '--include-info'));
    expect(malformed(report)).toEqual([]);
    expect(report.findings.filter((f) => f.relPath === PREAMBLE)).toEqual([]);
  });

  it('v1: a definition spanning lines, with % comments holding braces and nested groups, is one block', () => {
    const dir = withPreamble(
      [
        '\\newcommand{\\boxedrow}[2]{% two cells {',
        '  {\\bfseries #1}%',
        '  % a comment line in the middle }',
        '  \\begin{minipage}{0.5\\linewidth}{\\itshape #2}',
        '  \\end{minipage}',
        '',
        '  \\par',
        '}',
        '',
      ].join('\n'),
    );
    expect(malformed(data<Report>(cli(dir, 'verify')))).toEqual([]);
  });

  it('v2: \\def, \\gdef and \\edef with parameter text are read as definitions', () => {
    const dir = withPreamble(
      [
        '\\def\\twocell#1#2{%',
        '  \\begin{tabular}{@{}ll@{}}',
        '  #1 & #2',
        '  \\end{tabular}}',
        '\\long\\gdef\\pair(#1,#2){%',
        '  \\begin{center}#1 and #2',
        '}',
        '\\def\\closepair{\\end{center}}',
        '\\edef\\stamp{\\noexpand\\begin{flushright}}',
        '',
      ].join('\n'),
    );
    expect(malformed(data<Report>(cli(dir, 'verify')))).toEqual([]);
  });

  it('v3: the same definitions in the main file before \\begin{document} are not reported', () => {
    const dir = project();
    edit(dir, MAIN, (text) =>
      text.replace('\\usepackage{amsmath}\n', `\\usepackage{amsmath}\n${DEFINITIONS}`),
    );
    data(cli(dir, 'init', '--root', MAIN, '--supplement', SUPP));
    expect(malformed(data<Report>(cli(dir, 'verify')))).toEqual([]);
  });

  it('v4: a real unclosed environment in the body is still an error, beside a clean preamble', () => {
    const dir = withPreamble(DEFINITIONS);
    edit(dir, 'src/sections/approach.tex', (text) => `${text}\n\\begin{itemize}\n  \\item Open.\n`);
    const errors = malformed(data<Report>(cli(dir, 'verify')));
    expect(errors.map((f) => [f.relPath, f.details?.envName])).toEqual([
      ['src/sections/approach.tex', 'itemize'],
    ]);
  });

  it('v5: a real unbalanced brace is still an error, in the body and in an unclosed definition', () => {
    const dir = withPreamble(`${DEFINITIONS}\\newcommand{\\broken}{\\textbf{unclosed}\n`);
    edit(dir, 'src/sections/introduction.tex', (text) => `${text}\nA stray { brace here.\n`);
    const errors = malformed(data<Report>(cli(dir, 'verify')));
    expect(errors.map((f) => f.relPath).sort()).toEqual([
      PREAMBLE,
      'src/sections/introduction.tex',
    ]);
    expect(errors.find((f) => f.relPath === PREAMBLE)?.message).toContain('line 28');
  });

  it('v6: a command argument around a table (braces that balance across blocks) is info, not an error', () => {
    const dir = withPreamble(DEFINITIONS);
    edit(
      dir,
      'src/sections/findings.tex',
      (text) =>
        `${text}\n\\resizebox{\\linewidth}{!}{%\n\\begin{tabular}{ll}\nA & B\\\\\n\\end{tabular}%\n}\n`,
    );
    const report = data<Report>(cli(dir, 'verify', '--include-info'));
    expect(malformed(report)).toEqual([]);
    const infos = malformed(report, 'info');
    expect(infos.map((f) => f.relPath)).toEqual([
      'src/sections/findings.tex',
      'src/sections/findings.tex',
    ]);
    expect(infos[0]!.message).toMatch(/balance/);
  });
});

describe('KF-D27 "when it\'s still ambiguous, let the user choose between the candidates" (agents through `comments anchor`)', () => {
  const PERSON = { kind: 'human' as const, name: 'author' };
  /** A PDF comment on a title whose words are in the source twice, made as PDF View makes it. */
  function ambiguousComment(dir: string): string {
    edit(dir, MAIN, (text) =>
      text.replace(
        '\\maketitle\n',
        '\\maketitle\n{\\Huge Lantern\\\\[2pt]Harbor Survey\\par}\nThe Lantern Harbor Survey counts boats.\n',
      ),
    );
    const { anchor } = anchorPdfSelectionToSource({
      projectRoot: dir,
      page: 1,
      rects: [
        { x: 200, y: 120, w: 160, h: 30 },
        { x: 180, y: 152, w: 200, h: 30 },
      ],
      selectedText: 'Lantern\nHarbor Survey',
      document: MAIN,
    });
    expect(anchor.current).toMatchObject({ status: 'ambiguous', candidateCount: 2 });
    return createComment(dir, PERSON, {
      body: 'Make the title one line.',
      anchor: { kind: 'prebuilt', anchor: { ...anchor, anchorId: 'ANC-PENDING' } },
    }).commentId;
  }
  type Listed = {
    quote: string;
    anchor: { reliability: string };
    candidates: Array<{ candidate: number; relPath: string; line: number; context: string }>;
  };
  const AGENT = ['--actor-kind', 'agent', '--author', 'review-agent'];
  const lineOf = (dir: string, find: string) =>
    fs
      .readFileSync(path.join(dir, MAIN), 'utf8')
      .split('\n')
      .findIndex((l) => l.includes(find)) + 1;

  it('v5: an agent lists the passages with file, line and context, and --candidate anchors the comment', () => {
    const dir = project({ init: true });
    const id = ambiguousComment(dir);
    const listed = data<Listed>(cli(dir, 'comments', 'anchor', id));
    expect(listed.quote).toBe('Lantern Harbor Survey');
    expect(listed.anchor.reliability).toBe('ambiguous');
    expect(listed.candidates).toEqual([
      {
        candidate: 1,
        relPath: MAIN,
        line: lineOf(dir, '{\\Huge Lantern'),
        from: expect.any(Number),
        to: expect.any(Number),
        context: '{\\Huge Lantern\\\\[2pt]Harbor Survey\\par}',
      },
      {
        candidate: 2,
        relPath: MAIN,
        line: lineOf(dir, 'The Lantern'),
        from: expect.any(Number),
        to: expect.any(Number),
        context: 'The Lantern Harbor Survey counts boats.',
      },
    ]);

    const chosen = data<{
      anchor: { kind: string; current: { status: string; confidence: number } };
      location: { reliability: string; source: { quote: string } };
      chosen: { candidate: number };
    }>(cli(dir, 'comments', 'anchor', id, '--candidate', '1', ...AGENT));
    expect(chosen.anchor.kind).toBe('pdf_region');
    expect(chosen.location).toMatchObject({
      reliability: 'exact',
      source: { quote: 'Lantern\\\\[2pt]Harbor Survey' },
    });
    expect(chosen.chosen.candidate).toBe(1);
    const event = readEvents(dir).events.at(-1)!;
    expect(event).toMatchObject({
      type: 'comment.reanchored',
      actor: { kind: 'agent', name: 'review-agent' },
      payload: { chosen: { candidate: 1, of: 2, relPath: MAIN } },
    });
  });

  it('v6: --at <file>:<line> chooses the same way; a choice that names no candidate is refused and records nothing', () => {
    const dir = project({ init: true });
    const id = ambiguousComment(dir);
    const before = readEvents(dir).events.length;
    for (const args of [
      ['--candidate', '3'],
      ['--at', `${MAIN}:1`],
    ]) {
      const refused = cli(dir, 'comments', 'anchor', id, ...args, ...AGENT);
      expect(refused.status).not.toBe(0);
      expect(refused.json.error).toMatchObject({ code: 'INVALID_ANCHOR_CANDIDATE' });
      expect(refused.json.error?.message).toContain(`2: ${MAIN}:${lineOf(dir, 'The Lantern')}`);
    }
    expect(readEvents(dir).events).toHaveLength(before);

    const line = lineOf(dir, 'The Lantern');
    const chosen = data<{ location: { source: { quote: string } } }>(
      cli(dir, 'comments', 'anchor', id, '--at', `${MAIN}:${line}`, ...AGENT),
    );
    expect(chosen.location.source.quote).toBe('Lantern Harbor Survey');
  });
});

describe('KF-D32 "`comments list` is hard to read … the agent piped the JSON through Python just to see the id, status and body"', () => {
  const FINDINGS = 'src/sections/findings.tex';
  type Brief = {
    id: string;
    status: string;
    replies: unknown[];
    linkedRevisions?: Array<{ id: string; batch: string; status: string }>;
  };
  const brief = (dir: string) =>
    data<{ comments: Brief[] }>(cli(dir, 'comments', 'list', '--brief')).comments;
  /** An agent's proposal answering `commentId`, as the skill makes one. */
  function answer(dir: string, commentId: string, from: string, to: string) {
    return data<{ batch: { batchId: string }; revisions: Array<{ revisionId: string }> }>(
      cli(
        dir,
        'revisions',
        'propose',
        '--file',
        proposalJson({
          batchName: `Answer to ${commentId}`,
          revisions: [
            {
              explanation: `Answers ${commentId}`,
              commentIds: [commentId],
              sourceOps: [{ relPath: FINDINGS, expectedOriginal: from, replacement: to }],
            },
          ],
        }),
        '--author',
        'review-agent',
      ),
    );
  }
  const add = (dir: string, quote: string, body: string) =>
    data<{ commentId: string }>(
      cli(
        dir,
        'comments',
        'add',
        '--file',
        FINDINGS,
        '--quote',
        quote,
        '--body',
        body,
        '--author',
        'author',
      ),
    ).commentId;

  it('original: --brief names the suggestions that answer a comment, with their batch and status', () => {
    const dir = project({ init: true });
    const id = add(dir, 'shortened the slowest station', 'By how much?');
    const proposed = answer(
      dir,
      id,
      'shortened the slowest station',
      'cut the slowest station by a fifth',
    );
    const revisionId = proposed.revisions[0]!.revisionId;
    expect(brief(dir)).toEqual([
      expect.objectContaining({
        id,
        status: 'proposed',
        linkedRevisions: [
          {
            id: revisionId,
            shown: 'review-agent · 2',
            batch: proposed.batch.batchId,
            status: 'pending',
          },
        ],
      }),
    ]);
  });

  it('v1: after the person accepts, the brief entry says accepted, and the comment stays addressed', () => {
    const dir = project({ init: true });
    const id = add(dir, 'Error rates by shift', 'Which shifts?');
    const proposed = answer(dir, id, 'Error rates by shift', 'Error rates by night and day shift');
    data(
      cli(dir, 'batch', 'accept', proposed.batch.batchId, '--human-confirm', '--author', 'author'),
    );
    const [entry] = brief(dir);
    expect(entry).toMatchObject({
      id,
      status: 'addressed',
      linkedRevisions: [{ id: proposed.revisions[0]!.revisionId, status: 'accepted' }],
    });
  });

  it('v2 (guard): a comment no suggestion answers has no linkedRevisions field', () => {
    const dir = project({ init: true });
    const id = add(dir, 'Error rates by shift', 'Which shifts?');
    expect(Object.keys(brief(dir).find((c) => c.id === id)!)).not.toContain('linkedRevisions');
  });
});

describe('KF-D34 "A compile dry run doesn\'t report a page count … the agent had to regex-parse latexmk\'s stderrTail"', () => {
  const FINDINGS = 'src/sections/findings.tex';
  type PreviousBuild = { buildId: string; buildType: string; pageCount?: number };
  type Compile = { ok: boolean; pageCount?: number; previousBuild?: PreviousBuild };
  const pagesOf = async (file: string) =>
    (await PDFDocument.load(fs.readFileSync(file), { updateMetadata: false })).getPageCount();
  /** `revisions propose --dry-run --compile` on the main text, replacing a findings sentence. */
  async function dryRun(dir: string, replacement: string): Promise<Compile> {
    const preview = data<{ verify?: { summary: { shadowCompile?: Compile } } }>(
      await cliBuild(
        dir,
        'revisions',
        'propose',
        '--file',
        proposalJson({
          revisions: [
            {
              explanation: 'Reword',
              sourceOps: [
                { relPath: FINDINGS, expectedOriginal: 'Error rates by shift', replacement },
              ],
            },
          ],
        }),
        '--dry-run',
        '--compile',
        '--root',
        MAIN,
      ),
    );
    return preview.verify!.summary.shadowCompile!;
  }
  async function original(dir: string) {
    const built = data<{ ok: boolean; pdfPath: string; buildId: string; pageCount?: number }>(
      await cliBuild(dir, 'render', '--mode', 'canonical', '--root', MAIN),
    );
    expect(built.ok).toBe(true);
    return { ...built, pages: await pagesOf(built.pdfPath) };
  }
  const PAGE_BREAK = 'Error rates by shift\\clearpage\nThis sentence starts a page of its own.';

  it("original: the dry run reports the draft's pages and the latest Original build's", async () => {
    const dir = project({ init: true });
    const built = await original(dir);
    expect(await dryRun(dir, 'Error rates by work shift')).toMatchObject({
      ok: true,
      pageCount: built.pages,
      previousBuild: { buildId: built.buildId, buildType: 'canonical', pageCount: built.pages },
    });
  }, 120_000);

  it('v1: an edit that pushes text onto a new page counts one page more than the Original', async () => {
    const dir = project({ init: true });
    const built = await original(dir);
    const compile = await dryRun(dir, PAGE_BREAK);
    expect(compile.pageCount).toBe(built.pages + 1);
    expect(compile.previousBuild?.pageCount).toBe(built.pages);
  }, 120_000);

  it('v2: with no Original built yet, the draft has its pages and there is no previous build', async () => {
    const dir = project({ init: true });
    const compile = await dryRun(dir, 'Error rates by work shift');
    expect(compile.pageCount).toBeGreaterThan(0);
    expect(compile.previousBuild).toBeUndefined();
  }, 120_000);

  it('v3: a render returns its pages, pdf info records them, and verify --compile reports both', async () => {
    const dir = project({ init: true });
    const built = await original(dir);
    expect(built.pageCount).toBe(built.pages);
    expect(
      data<{ build: { pageCount?: number } }>(cli(dir, 'pdf', 'info', built.buildId)).build
        .pageCount,
    ).toBe(built.pages);
    const verify = data<{ summary: { shadowCompile?: Compile } }>(
      await cliBuild(dir, 'verify', '--compile', '--root', MAIN),
    );
    expect(verify.summary.shadowCompile).toMatchObject({
      pageCount: built.pages,
      previousBuild: { buildId: built.buildId, pageCount: built.pages },
    });
  }, 120_000);

  it('v4: an Original recorded before page counts were kept has its pages read from its SyncTeX', async () => {
    const dir = project({ init: true });
    const built = await original(dir);
    // The build as an older PalimTeX recorded it: no pageCount.
    const log = ownFile(dir);
    const lines = fs.readFileSync(log, 'utf8').split('\n');
    const older = lines.map((line) => {
      if (!line.includes('"pdf.build_published"')) return line;
      const event = JSON.parse(line) as { payload: { build: Record<string, unknown> } };
      delete event.payload.build.pageCount;
      return JSON.stringify(event);
    });
    expect(older).not.toEqual(lines);
    fs.writeFileSync(log, older.join('\n'));
    expect(
      data<{ build: { pageCount?: number } }>(cli(dir, 'pdf', 'info', built.buildId)).build
        .pageCount,
    ).toBe(undefined);
    const compile = await dryRun(dir, PAGE_BREAK);
    expect(compile.previousBuild).toMatchObject({ buildId: built.buildId, pageCount: built.pages });
    expect(compile.pageCount).toBe(built.pages + 1);
  }, 120_000);
});

describe('KF-D31 "agree with the two proposed changes" … the agent had to guess what it meant, and the agreement is recorded nowhere', () => {
  const FINDINGS = 'src/sections/findings.tex';
  const person = { kind: 'human' as const, name: 'author' };
  type Entry = { kind: string; by: string; byKind: string; new?: boolean; body?: string } & Record<
    string,
    unknown
  >;
  type Shown = {
    requestId: string;
    note?: string;
    comments: Array<{
      id: string;
      status: string;
      file: string;
      line: number;
      quote: string;
      thread: Entry[];
    }>;
  };
  const add = (dir: string, quote: string, body: string) =>
    data<{ commentId: string }>(
      cli(
        dir,
        'comments',
        'add',
        '--file',
        FINDINGS,
        '--quote',
        quote,
        '--body',
        body,
        '--author',
        'author',
      ),
    ).commentId;
  /** The agent answers a comment with a suggestion, as the skill does. */
  const suggest = (dir: string, commentId: string, from: string, to: string) =>
    data<{ revisions: Array<{ revisionId: string }> }>(
      cli(
        dir,
        'revisions',
        'propose',
        '--file',
        proposalJson({
          batchName: `Answer to ${commentId}`,
          revisions: [
            {
              explanation: `Answers ${commentId}`,
              commentIds: [commentId],
              sourceOps: [{ relPath: FINDINGS, expectedOriginal: from, replacement: to }],
            },
          ],
        }),
        '--author',
        'review-agent',
      ),
    ).revisions[0]!.revisionId;
  /** Two comments the agent answered with suggestions, and the person's "agreed" on each, sent. */
  function agreedOnBoth(dir: string) {
    const c1 = add(dir, 'shortened the slowest station', 'By how much?');
    const c2 = add(dir, 'Error rates by shift', 'Which shifts?');
    const r1 = suggest(
      dir,
      c1,
      'shortened the slowest station',
      'shortened the slowest station by a third',
    );
    const r2 = suggest(dir, c2, 'Error rates by shift', 'Error rates by night and day shift');
    const reply1 = replyComment(dir, person, c1, 'Agreed with this change.').replies.at(-1)!;
    const reply2 = replyComment(dir, person, c2, 'Agreed with this change.').replies.at(-1)!;
    const request = requestAgent(dir, person, {
      items: [
        { commentId: c1, replyId: reply1.replyId },
        { commentId: c2, replyId: reply2.replyId },
      ],
      note: 'Agree with the two proposed changes.',
    });
    return { c1, c2, r1, r2, requestId: request.requestId };
  }

  it("original: the agreement is a reply on each suggestion's thread, and the request shows the agent which", () => {
    const dir = project({ init: true });
    const { c1, c2, r1, r2, requestId } = agreedOnBoth(dir);
    expect(plain(requestId)).toBe('SEND-001');
    const shown = data<Shown>(cli(dir, 'requests', 'show', requestId));
    expect(shown.note).toBe('Agree with the two proposed changes.');
    expect(shown.comments.map((c) => c.id)).toEqual([c1, c2]);
    for (const [comment, revisionId] of [
      [shown.comments[0]!, r1],
      [shown.comments[1]!, r2],
    ] as const) {
      expect(comment).toMatchObject({ file: FINDINGS, status: 'proposed' });
      expect(comment.thread.map((e) => e.kind)).toEqual(['comment', 'proposed', 'reply', 'sent']);
      // The person's reply follows the very suggestion it agrees with, and it is what is new.
      expect(comment.thread[1]).toMatchObject({
        revisionId,
        by: 'review-agent',
        status: 'pending',
      });
      expect(comment.thread[2]).toMatchObject({
        body: 'Agreed with this change.',
        by: 'author',
        byKind: 'human',
        new: true,
      });
      expect(comment.thread[0]!.new).toBeUndefined();
    }
  });

  it('v1: the agent answers in each thread and marks the request done; the open list then has none', () => {
    const dir = project({ init: true });
    const { c1, requestId } = agreedOnBoth(dir);
    expect(data<{ requests: unknown[] }>(cli(dir, 'requests', 'list', '--open')).requests).toEqual([
      expect.objectContaining({ requestId, items: 2, requestedBy: 'author' }),
    ]);
    data(
      cli(
        dir,
        'comments',
        'reply',
        c1,
        '--body',
        'Thanks: over to you to accept.',
        '--actor-kind',
        'agent',
        '--author',
        'review-agent',
      ),
    );
    const done = data<{ answeredAt?: string }>(
      cli(
        dir,
        'requests',
        'done',
        requestId,
        '--note',
        'Both are ready for you to accept.',
        '--author',
        'review-agent',
      ),
    );
    expect(done.answeredAt).toBeTruthy();
    expect(data<{ requests: unknown[] }>(cli(dir, 'requests', 'list', '--open')).requests).toEqual(
      [],
    );
    const thread = data<{ thread: Entry[] }>(cli(dir, 'comments', 'thread', c1)).thread;
    expect(thread.map((e) => e.kind)).toEqual([
      'comment',
      'proposed',
      'reply',
      'sent',
      'reply',
      'answered',
    ]);
    expect(thread.at(-1)).toMatchObject({
      requestId,
      note: 'Both are ready for you to accept.',
      by: 'review-agent',
      byKind: 'agent',
    });
  });

  it('v2: the rules stay: the agent still cannot accept the agreed suggestion on its own', () => {
    const dir = project({ init: true });
    const { r1 } = agreedOnBoth(dir);
    const refused = cli(
      dir,
      'revisions',
      'accept',
      r1,
      '--actor-kind',
      'agent',
      '--author',
      'review-agent',
    );
    expect(refused.json.ok).toBe(false);
    expect(refused.json.error?.code).toBeTruthy();
  });

  it('KF-D86 v8: a comment that takes an accepted suggestion further tells the agent which, and what was asked before', () => {
    const dir = project({ init: true });
    const c1 = add(dir, 'shortened the slowest station', 'By how much?');
    const r1 = suggest(
      dir,
      c1,
      'shortened the slowest station',
      'shortened the slowest station by a third',
    );
    const { followUp } = acceptAndSettle(dir, person, [r1], { instruct: 'Name the table too.' });
    const { requestId } = requestAgent(dir, person, {
      items: [{ commentId: followUp!.commentId }],
    });
    const [shown] = data<{ comments: Array<Record<string, unknown>> }>(
      cli(dir, 'requests', 'show', requestId),
    ).comments;
    expect(shown).toMatchObject({
      id: followUp!.commentId,
      body: 'Name the table too.',
      quote: 'by a third',
      follows: { comments: [{ id: c1, body: 'By how much?' }], accepted: [r1] },
    });
    // One that follows nothing says nothing of it.
    const own = requestAgent(dir, person, { items: [{ commentId: c1 }] }).requestId;
    const [plain] = data<{ comments: Array<Record<string, unknown>> }>(
      cli(dir, 'requests', 'show', own),
    ).comments;
    expect(plain).not.toHaveProperty('follows');
  });

  it('KF-D110 v4: told why a suggestion was turned down: in its comment, or by a new one that names it', () => {
    const dir = project({ init: true });
    const words = 'shortened the slowest station';
    const c1 = add(dir, words, 'By how much?');
    const r1 = suggest(dir, c1, words, `${words} by a third`);
    const told = rejectAndInstruct(dir, person, [r1], { instruct: 'Give the minutes.' }).comment;
    const replyId = told.replies.at(-1)!.replyId;
    const c2 = add(dir, 'Error rates by shift', 'Which shifts?');
    resolveComment(dir, person, c2);
    const r2 = suggest(dir, c2, 'Error rates by shift', 'Error rates by day');
    const anew = rejectAndInstruct(dir, person, [r2], { instruct: 'Shifts matter.' }).comment;
    const { requestId } = requestAgent(dir, person, {
      items: [{ commentId: c1, replyId }, { commentId: anew.commentId }],
    });
    const [first, second] = data<{ comments: Array<Record<string, unknown>> }>(
      cli(dir, 'requests', 'show', requestId),
    ).comments;
    expect(first).toMatchObject({ linkedRevisions: [{ id: r1, status: 'rejected' }] });
    expect((first!.thread as object[]).slice(-2)).toMatchObject([
      { kind: 'reply', body: 'Give the minutes.', new: true },
      { kind: 'sent' },
    ]);
    expect(second).toMatchObject({ body: 'Shifts matter.', follows: { rejected: [r2] } });
    expect(second!.follows).not.toHaveProperty('accepted');
  });

  it('v3: an unknown request is refused, and a request is done once', () => {
    const dir = project({ init: true });
    const { requestId } = agreedOnBoth(dir);
    expect(cli(dir, 'requests', 'show', 'SEND-999').json.error?.code).toBe('REQUEST_NOT_FOUND');
    data(cli(dir, 'requests', 'done', requestId));
    expect(cli(dir, 'requests', 'done', requestId).json.error?.code).toBe(
      'REQUEST_ALREADY_ANSWERED',
    );
  });
});

describe('KF-D35 "after a linked revision is accepted, its comment stays addressed until the person resolves it"', () => {
  const FINDINGS = 'src/sections/findings.tex';
  it('original: the thread shows the accepted suggestion with who accepted it; the comment stays addressed', () => {
    const dir = project({ init: true });
    const id = data<{ commentId: string }>(
      cli(
        dir,
        'comments',
        'add',
        '--file',
        FINDINGS,
        '--quote',
        'Error rates by shift',
        '--body',
        'Which shifts?',
        '--author',
        'author',
      ),
    ).commentId;
    const batch = data<{ batch: { batchId: string } }>(
      cli(
        dir,
        'revisions',
        'propose',
        '--file',
        proposalJson({
          revisions: [
            {
              explanation: 'Name the shifts',
              commentIds: [id],
              sourceOps: [
                {
                  relPath: FINDINGS,
                  expectedOriginal: 'Error rates by shift',
                  replacement: 'Error rates by night and day shift',
                },
              ],
            },
          ],
        }),
        '--author',
        'review-agent',
      ),
    ).batch.batchId;
    data(cli(dir, 'batch', 'accept', batch, '--human-confirm', '--author', 'author'));
    const shown = data<{
      status: string;
      thread: Array<{ kind: string; by: string; decision?: string; status?: string }>;
    }>(cli(dir, 'comments', 'thread', id));
    expect(shown.status).toBe('addressed');
    expect(shown.thread.map((e) => e.kind)).toEqual(['comment', 'proposed', 'decided']);
    expect(shown.thread[1]).toMatchObject({ status: 'accepted' });
    expect(shown.thread[2]).toMatchObject({ decision: 'accepted', by: 'author' });
  });
});

describe('KF-D49 "if you edit the comment, it will show a nested added comment … Just if I\'m editing comments, I\'m just editing comments"', () => {
  const FINDINGS = 'src/sections/findings.tex';
  const person = { kind: 'human' as const, name: 'author' };
  type Entry = { kind: string; body?: string; by: string; new?: boolean };

  it('v5: a comment edited in VS Code reaches the agent as its words now, in `comments thread` and `requests show`, with no entry for the edit', () => {
    const dir = project({ init: true });
    const id = data<{ commentId: string }>(
      cli(
        dir,
        'comments',
        'add',
        '--file',
        FINDINGS,
        '--quote',
        'Error rates by shift',
        '--body',
        'Which shift?',
        '--author',
        'author',
      ),
    ).commentId;
    // The sidebar's Edit (the CLI has no edit command).
    editComment(dir, person, id, 'Which shifts, and by how much?');
    const thread = data<{ thread: Entry[] }>(cli(dir, 'comments', 'thread', id));
    expect(thread.thread).toMatchObject([
      { kind: 'comment', body: 'Which shifts, and by how much?', by: 'author' },
    ]);
    const { requestId } = requestAgent(dir, person, { items: [{ commentId: id }] });
    const shown = data<{ comments: Array<{ id: string; thread: Entry[] }> }>(
      cli(dir, 'requests', 'show', requestId),
    );
    expect(shown.comments[0]!.thread.map((e) => [e.kind, e.body])).toEqual([
      ['comment', 'Which shifts, and by how much?'],
      ['sent', undefined],
    ]);
    expect(shown.comments[0]!.thread[0]!.new).toBe(true);
  });
});

/** The words on a PDF's pages, spaces collapsed (poppler's pdftotext). */
const wordsOf = (pdf: string) =>
  spawnSync('pdftotext', [pdf, '-'], { encoding: 'utf8' }).stdout.replace(/\s+/g, ' ');

/** One suggestion pending on the main text: "Error rates by shift" → "… per night and day shift". */
function suggestOnMain(dir: string): { batchId: string; revisionId: string } {
  const proposed = data<{ batch: { batchId: string }; revisions: Array<{ revisionId: string }> }>(
    cli(
      dir,
      'revisions',
      'propose',
      '--file',
      proposalJson({
        revisions: [
          {
            explanation: 'Name both shifts',
            sourceOps: [
              {
                relPath: 'src/sections/findings.tex',
                expectedOriginal: 'Error rates by shift',
                replacement: 'Error rates per night and day shift',
              },
            ],
          },
        ],
      }),
      '--author',
      'review-agent',
    ),
  );
  return { batchId: proposed.batch.batchId, revisionId: proposed.revisions[0]!.revisionId };
}

type RenderData = {
  ok: boolean;
  mode: string;
  pdfPath: string;
  outputDir: string;
  outDir: string;
  recorded?: boolean;
  buildId?: string;
  pdfBuildHash: string;
  renderedCopyPath?: string;
  proposalScope?: { batchId?: string };
};

const SKILL_DIR = path.join(REPO_ROOT, 'skills', 'palimtex-review-skill', 'palimtex-review');
const skillText = (rel: string) => fs.readFileSync(path.join(SKILL_DIR, rel), 'utf8');

describe('KF-D37 "The requests family is absent from the skill … I\'d have finished the task with SEND-001 still open"', () => {
  // Cause: the agent read a copy of the skill installed on Dec 1; the requests commands were
  // added to the repository's skill on Dec 8. These keep the skill's own text complete.
  /** One numbered workflow step of SKILL.md, up to the next heading. */
  const step = (n: number) => {
    const text = skillText('SKILL.md');
    const from = text.indexOf(`### ${n}.`);
    const to = text.indexOf('\n#', from + 4);
    return text.slice(from, to < 0 ? undefined : to);
  };

  it('original: the workflow starts with the open requests and hands back with requests done', () => {
    expect(step(1)).toContain('palimtex requests list --open');
    expect(step(1)).toContain('palimtex requests show');
    expect(step(3)).toContain('palimtex requests done');
  });

  it("v1: every command and subcommand of the CLI is in the skill's CLI reference", async () => {
    const { createProgram } = (await import(pathToFileURL(CLI_BIN).href)) as {
      createProgram: () => {
        commands: Array<{ name(): string; commands: Array<{ name(): string }> }>;
      };
    };
    const docs = skillText('SKILL.md') + skillText('references/cli-protocol.md');
    const names = createProgram().commands.flatMap((command) =>
      command.commands.length > 0
        ? command.commands.map((sub) => `${command.name()} ${sub.name()}`)
        : [command.name()],
    );
    expect(names.length).toBeGreaterThan(40);
    expect(names.filter((name) => !new RegExp(`\\b${name}\\b`).test(docs))).toEqual([]);
  });

  it("v2: install:skill replaces an agent's older copy with the repository's skill", () => {
    const skills = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kf-skills-'));
    tempDirs.push(skills);
    // An older copy, with a reference file the skill no longer has.
    fs.mkdirSync(path.join(skills, 'palimtex-review', 'references'), { recursive: true });
    fs.writeFileSync(path.join(skills, 'palimtex-review', 'SKILL.md'), 'An older skill.\n');
    fs.writeFileSync(path.join(skills, 'palimtex-review', 'references', 'gone.md'), 'Old.\n');
    const installer = path.join(REPO_ROOT, 'skills', 'palimtex-review-skill', 'install.mjs');
    const run = spawnSync(process.execPath, [installer, skills], { encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
    const files = (dir: string) =>
      fs
        .readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
        .sort();
    const installed = path.join(skills, 'palimtex-review');
    expect(files(installed)).toEqual(files(SKILL_DIR));
    for (const file of files(SKILL_DIR)) {
      expect(fs.readFileSync(path.join(installed, file), 'utf8')).toBe(skillText(file));
    }
  });
});

describe('KF-D41 "Bare palimtex render defaults to --mode proposed … defaulting to the speculative build is surprising"', () => {
  it('original: a bare render builds the Original, not the pending suggestion', async () => {
    const dir = project({ init: true });
    suggestOnMain(dir);
    const built = data<RenderData>(await cliBuild(dir, 'render', '--root', MAIN));
    expect(built).toMatchObject({ ok: true, mode: 'canonical' });
    expect(wordsOf(built.pdfPath)).toContain('Error rates by shift');
    expect(wordsOf(built.pdfPath)).not.toContain('night and day');
  });

  it("v1: --batch without --mode still builds that batch's Proposed PDF", async () => {
    const dir = project({ init: true });
    const { batchId } = suggestOnMain(dir);
    const built = data<RenderData>(
      await cliBuild(dir, 'render', '--root', MAIN, '--batch', batchId),
    );
    expect(built).toMatchObject({ ok: true, mode: 'proposed', proposalScope: { batchId } });
    expect(wordsOf(built.pdfPath)).toContain('night and day');
  });

  it('v2: render --help lists the Original first and names it the default', () => {
    const help = spawnSync(process.execPath, [CLI_BIN, 'render', '--help'], {
      encoding: 'utf8',
    }).stdout.replace(/\s+/g, ' ');
    expect(help).toMatch(/--mode <mode> canonical \(the Original\) \| proposed \| redline/);
    expect(help).toContain('(default: "canonical")');
  });
});

describe('KF-D39 "--no-archive did the opposite of its help text … produced palimtex/build/archive/…/BLD-…/"', () => {
  // Cause: not this render. VS Code built and recorded the Proposed PDF when the agent's
  // suggestions landed (D22), as the same builder name the CLI records. Now a render says
  // whether it was recorded, and the history says who built each build.
  const builds = (dir: string) =>
    data<{ builds: Array<{ build: { buildId: string }; builtBy?: unknown }> }>(
      cli(dir, 'pdf', 'history'),
    ).builds;

  it('original: render --mode proposed --no-archive records nothing, archives nothing, and says so', async () => {
    const dir = project({ init: true });
    suggestOnMain(dir);
    const built = data<RenderData>(
      await cliBuild(dir, 'render', '--mode', 'proposed', '--no-archive', '--root', MAIN),
    );
    expect(built).toMatchObject({ ok: true, recorded: false });
    expect(built.buildId).toBeUndefined();
    expect(wordsOf(built.pdfPath)).toContain('night and day');
    expect(builds(dir)).toEqual([]);
    const archive = path.join(dir, 'palimtex', 'build', 'archive');
    const kept = fs.existsSync(archive) ? fs.readdirSync(archive, { recursive: true }) : [];
    expect(kept.filter((entry) => String(entry).includes('BLD-'))).toEqual([]);
  });

  it('v1: a recorded render says so, with its build', async () => {
    const dir = project({ init: true });
    suggestOnMain(dir);
    const built = data<RenderData>(
      await cliBuild(dir, 'render', '--mode', 'proposed', '--root', MAIN),
    );
    expect(built).toMatchObject({
      ok: true,
      recorded: true,
      buildId: expect.stringMatching(/^BLD-/),
    });
  });

  it("v2: pdf history says who built each build, so VS Code's build is told apart from the CLI's", async () => {
    const dir = project({ init: true });
    suggestOnMain(dir);
    // What PDF View does when an agent's suggestions land (D22).
    const vscodeBuild = await renderPdfAsync(dir, {
      mode: 'proposed',
      rootTex: MAIN,
      actor: { kind: 'system', name: 'palimtex-vscode' },
    });
    expect(vscodeBuild.ok, vscodeBuild.logTail).toBe(true);
    const cliBuilt = data<RenderData>(await cliBuild(dir, 'render', '--root', MAIN));
    const byId = new Map(builds(dir).map((entry) => [entry.build.buildId, entry.builtBy]));
    expect(byId.get(vscodeBuild.buildId!)).toEqual({ kind: 'system', name: 'palimtex-vscode' });
    expect(byId.get(cliBuilt.buildId!)).toEqual({ kind: 'system', name: 'palimtex-render' });
  });
});

describe('KF-D40 "The proposed render doesn\'t say where it put the PDF … outputDir and outDir as palimtex/rendered, but the file wasn\'t there"', () => {
  /** The result's folder holds its PDF. */
  const honest = (built: RenderData) => {
    expect(built.outputDir).toBe(path.dirname(built.pdfPath));
    expect(built.outDir).toBe(built.outputDir);
    expect(fs.existsSync(built.pdfPath)).toBe(true);
  };

  it('original: an unrecorded Proposed render names the folder its PDF is in', async () => {
    const dir = project({ init: true });
    suggestOnMain(dir);
    honest(
      data<RenderData>(
        await cliBuild(dir, 'render', '--mode', 'proposed', '--no-archive', '--root', MAIN),
      ),
    );
  });

  it('v1: a recorded Proposed render names the folder of its recorded PDF', async () => {
    const dir = project({ init: true });
    suggestOnMain(dir);
    honest(data<RenderData>(await cliBuild(dir, 'render', '--mode', 'proposed', '--root', MAIN)));
  });

  it('v2: an Original render names its recorded PDF and its copy in the render folder', async () => {
    const dir = project({ init: true });
    const built = data<RenderData>(await cliBuild(dir, 'render', '--root', MAIN));
    honest(built);
    expect(built.renderedCopyPath).toBe(path.join(dir, 'rendered_pdfs', 'article.pdf'));
    expect(sha256(fs.readFileSync(built.renderedCopyPath!))).toBe(built.pdfBuildHash);
  });
});

describe('KF-D42 "verify findings are 100% noise here. Every run returns the same 12 MALFORMED_BLOCK infos whose own message says they are not errors"', () => {
  type Report = {
    findings: Array<Finding & { severity: string }>;
    summary: { errors: number; warnings: number; infos: number; unlistedInfos?: number };
  };
  /** A command argument around a table: braces that balance across blocks, a notice (D26 v6). */
  function withNotices(): string {
    const dir = project({ init: true });
    edit(
      dir,
      'src/sections/findings.tex',
      (text) =>
        `${text}\n\\resizebox{\\linewidth}{!}{%\n\\begin{tabular}{ll}\nA & B\\\\\n\\end{tabular}%\n}\n`,
    );
    return dir;
  }
  const severities = (report: Report) => [...new Set(report.findings.map((f) => f.severity))];

  it('original: verify counts the notices but does not list them, and says how many it left out', () => {
    const report = data<Report>(cli(withNotices(), 'verify'));
    expect(report.findings.filter((f) => f.severity === 'info')).toEqual([]);
    expect(report.summary).toMatchObject({ infos: 2, unlistedInfos: 2 });
  });

  it('v1: --include-info lists them', () => {
    const report = data<Report>(cli(withNotices(), 'verify', '--include-info'));
    expect(report.findings.filter((f) => f.severity === 'info').map((f) => f.code)).toEqual([
      'MALFORMED_BLOCK',
      'MALFORMED_BLOCK',
    ]);
    expect(report.summary.unlistedInfos).toBeUndefined();
  });

  it('v2: errors and warnings are still listed; the notices beside them are not', () => {
    const dir = withNotices();
    edit(dir, 'src/sections/findings.tex', (text) => `${text}\nSee \\ref{fig:nowhere}.\n`);
    const report = data<Report>(cli(dir, 'verify'));
    expect(report.summary.warnings + report.summary.errors).toBeGreaterThan(0);
    expect(severities(report)).not.toContain('info');
    expect(report.findings.length).toBe(report.summary.errors + report.summary.warnings);
  });

  it("v3: a draft's dry run with --compile leaves its notices out the same way", async () => {
    const dir = withNotices();
    const preview = data<{ verify: Report }>(
      await cliBuild(
        dir,
        'revisions',
        'propose',
        '--file',
        proposalJson({
          revisions: [
            {
              explanation: 'Reword',
              sourceOps: [
                {
                  relPath: 'src/sections/findings.tex',
                  expectedOriginal: 'Error rates by shift',
                  replacement: 'Error rates per shift',
                },
              ],
            },
          ],
        }),
        '--dry-run',
        '--compile',
        '--root',
        MAIN,
      ),
    );
    expect(severities(preview.verify)).not.toContain('info');
    expect(preview.verify.summary).toMatchObject({ infos: 2, unlistedInfos: 2 });
  });
});

const RENDERED = 'rendered_pdfs';
/** The files in a project folder, sorted; none when it does not exist. */
const filesIn = (dir: string, rel: string) =>
  fs.existsSync(path.join(dir, rel)) ? fs.readdirSync(path.join(dir, rel)).sort() : [];
const pdfHash = (file: string) => sha256(fs.readFileSync(file));

describe('KF-D43 "If I copy out of the rendered PDF, I always have the old version instead of the new proposed version … it just doesn\'t fold in everything"', () => {
  it('original: with a suggestion pending, the render folder has the Original and the Proposed PDF, each the newest', async () => {
    const dir = project({ init: true });
    data(await cliBuild(dir, 'render', '--root', MAIN));
    suggestOnMain(dir);
    const proposed = data<RenderData>(
      await cliBuild(dir, 'render', '--mode', 'proposed', '--root', MAIN),
    );
    expect(proposed.renderedCopyPath).toBe(path.join(dir, RENDERED, 'article_proposed.pdf'));
    expect(pdfHash(proposed.renderedCopyPath!)).toBe(proposed.pdfBuildHash);
    expect(filesIn(dir, RENDERED)).toEqual(['article.pdf', 'article_proposed.pdf']);
    expect(wordsOf(proposed.renderedCopyPath!)).toContain('Error rates per night and day shift');
    expect(wordsOf(path.join(dir, RENDERED, 'article.pdf'))).toContain('Error rates by shift');
  });

  it('v1: once the person accepts, the Proposed copy goes and the next render puts the accepted words in the Original', async () => {
    const dir = project({ init: true });
    const { revisionId } = suggestOnMain(dir);
    data(await cliBuild(dir, 'render', '--mode', 'proposed', '--root', MAIN));
    const accepted = data<{ removedCopies?: string[] }>(
      cli(dir, 'revisions', 'accept', revisionId, '--human-confirm'),
    );
    expect(accepted.removedCopies).toEqual([`${RENDERED}/article_proposed.pdf`]);
    expect(filesIn(dir, RENDERED)).toEqual([]);
    const original = data<RenderData>(await cliBuild(dir, 'render', '--root', MAIN));
    expect(filesIn(dir, RENDERED)).toEqual(['article.pdf']);
    expect(pdfHash(path.join(dir, RENDERED, 'article.pdf'))).toBe(original.pdfBuildHash);
    expect(wordsOf(path.join(dir, RENDERED, 'article.pdf'))).toContain(
      'Error rates per night and day shift',
    );
  });

  it('v2: a rejected suggestion takes its Proposed and Redline copies with it', async () => {
    const dir = project({ init: true });
    const { revisionId } = suggestOnMain(dir);
    data(await cliBuild(dir, 'render', '--mode', 'proposed', '--root', MAIN));
    data(await cliBuild(dir, 'render', '--mode', 'redline', '--root', MAIN));
    expect(filesIn(dir, RENDERED)).toEqual(['article_proposed.pdf', 'article_redline.pdf']);
    const rejected = data<{ removedCopies?: string[] }>(
      cli(dir, 'revisions', 'reject', revisionId, '--reason', 'Keep the shorter heading'),
    );
    expect(rejected.removedCopies).toEqual([
      `${RENDERED}/article_proposed.pdf`,
      `${RENDERED}/article_redline.pdf`,
    ]);
    expect(filesIn(dir, RENDERED)).toEqual([]);
  });

  it("v3: deciding the main text's suggestions keeps the supplement's Proposed copy while its own are pending", async () => {
    const dir = project({ init: true });
    const { revisionId } = suggestOnMain(dir);
    data(
      cli(
        dir,
        'revisions',
        'propose',
        '--file',
        proposalJson({
          revisions: [
            {
              explanation: 'Plural caption',
              sourceOps: [
                {
                  relPath: SUPP,
                  expectedOriginal: 'Error rate by shift.',
                  replacement: 'Error rates by shift.',
                },
              ],
            },
          ],
        }),
        '--author',
        'review-agent',
      ),
    );
    data(await cliBuild(dir, 'render', '--mode', 'proposed', '--root', MAIN));
    data(await cliBuild(dir, 'render', '--mode', 'proposed', '--root', SUPP));
    expect(filesIn(dir, RENDERED)).toEqual(['article_proposed.pdf', 'supplement_proposed.pdf']);
    const accepted = data<{ removedCopies?: string[] }>(
      cli(dir, 'revisions', 'accept', revisionId, '--human-confirm'),
    );
    expect(accepted.removedCopies).toEqual([`${RENDERED}/article_proposed.pdf`]);
    expect(filesIn(dir, RENDERED)).toEqual(['supplement_proposed.pdf']);
  });

  it('v4: a Proposed render with nothing pending writes no Proposed copy', async () => {
    const dir = project({ init: true });
    const built = data<RenderData>(
      await cliBuild(dir, 'render', '--mode', 'proposed', '--root', MAIN),
    );
    expect(built.renderedCopyPath).toBeUndefined();
    expect(filesIn(dir, RENDERED)).toEqual([]);
  });
});

describe("KF-D44 \"There's like convoluted folders. Like there's render PDF, there's a palimtex folder, and there's a rendered folder. Like have a uniform shape … how to start a folder from scratch, how to transform a current folder\"", () => {
  type Plan = {
    matches: boolean;
    renderDir: string;
    currentRenderDir?: string;
    changes: Array<{ kind: string; path: string; to?: string }>;
    keptFiles: string[];
    summary: string;
  };
  type LayoutStatus = { matches: boolean; renderDir: string; changes: number; next?: string };
  type Build = { buildId: string; artifacts: { pdfRelPath: string } };

  const configPath = (dir: string) => path.join(dir, 'palimtex', 'config.json');
  const setConfig = (dir: string, change: (config: Record<string, unknown>) => void) => {
    const config = JSON.parse(fs.readFileSync(configPath(dir), 'utf8')) as Record<string, unknown>;
    change(config);
    fs.writeFileSync(configPath(dir), `${JSON.stringify(config, null, 2)}\n`);
  };
  const buildOf = (dir: string, buildId: string) =>
    data<{ build: Build }>(cli(dir, 'pdf', 'info', buildId)).build;
  /** Every file under the project, with its hash (what a command that changes nothing keeps). */
  const tree = (dir: string) =>
    Object.fromEntries(
      fs
        .readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
        .filter((rel) => !rel.startsWith(path.join('palimtex', 'state')))
        .sort()
        .map((rel) => [rel, pdfHash(path.join(dir, rel))]),
    );

  /**
   * The folder as the report showed it, built as older versions left it: `rendered_pdfs/` with
   * an Original from before, `palimtex/rendered/` (the older render folder, set in the config)
   * with the newest Original and its record's PDF in `archive/<day>/article_<time>.pdf`.
   */
  async function olderShape(): Promise<{ dir: string; older: string; newest: string }> {
    const dir = project({ init: true });
    const older = data<RenderData>(await cliBuild(dir, 'render', '--root', MAIN)).buildId!;
    setConfig(dir, (config) => {
      config.renderDir = 'palimtex/rendered';
    });
    edit(dir, 'src/sections/findings.tex', (text) =>
      text.replace('Error rates by shift', 'Error rates for each shift'),
    );
    const newest = data<RenderData>(await cliBuild(dir, 'render', '--root', MAIN)).buildId!;
    const record = buildOf(dir, newest);
    const at = data<{ build: { publishedAt: string } }>(cli(dir, 'pdf', 'info', newest)).build
      .publishedAt;
    const { date, time } = localRenderStamp(at);
    const rel = `palimtex/rendered/archive/${date}/article_${time}.pdf`;
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.renameSync(path.join(dir, record.artifacts.pdfRelPath), path.join(dir, rel));
    transact(dir, { kind: 'system', name: 'older-version' }, () => [
      {
        type: 'pdf.artifacts_relocated',
        payload: {
          moveId: `older-${newest}`,
          toRenderDir: 'palimtex/rendered',
          builds: [{ buildId: newest, pdfRelPath: rel }],
        },
      },
    ]);
    expect(filesIn(dir, RENDERED)).toEqual(['article.pdf']);
    expect(filesIn(dir, 'palimtex/rendered')).toEqual(['archive', 'article.pdf']);
    return { dir, older, newest };
  }

  it('original: status reports the older shape, layout check lists the changes and changes nothing, layout apply tidies into the one shape', async () => {
    const { dir, older, newest } = await olderShape();
    const stale = pdfHash(path.join(dir, RENDERED, 'article.pdf'));
    expect(stale).not.toBe(pdfHash(path.join(dir, 'palimtex/rendered/article.pdf')));

    const status = data<{ layout: LayoutStatus }>(cli(dir, 'status')).layout;
    expect(status).toMatchObject({ matches: false, renderDir: RENDERED });
    expect(status.changes).toBeGreaterThan(0);
    expect(status.next).toContain('palimtex layout apply');

    const before = tree(dir);
    const plan = data<Plan>(cli(dir, 'layout', 'check'));
    expect(plan).toMatchObject({
      matches: false,
      currentRenderDir: 'palimtex/rendered',
      renderDir: RENDERED,
    });
    expect(plan.changes.map((change) => change.kind)).toEqual(
      expect.arrayContaining(['render-folder', 'record-moved']),
    );
    expect(plan.summary).toContain('older shape');
    expect(tree(dir)).toEqual(before);

    const applied = data<{ matches: boolean; renderDir: string }>(cli(dir, 'layout', 'apply'));
    expect(applied).toMatchObject({ matches: true, renderDir: RENDERED });
    expect(filesIn(dir, RENDERED)).toEqual(['article.pdf']);
    // The copy to take out is the newest Original, not the one from before.
    const newestPdf = buildOf(dir, newest).artifacts.pdfRelPath;
    expect(newestPdf).toMatch(
      new RegExp(`^palimtex/build/archive/\\d{4}-\\d{2}-\\d{2}/${newest}/manuscript\\.pdf$`),
    );
    expect(pdfHash(path.join(dir, RENDERED, 'article.pdf'))).toBe(
      pdfHash(path.join(dir, newestPdf)),
    );
    expect(wordsOf(path.join(dir, RENDERED, 'article.pdf'))).toContain(
      'Error rates for each shift',
    );
    expect(buildOf(dir, older).artifacts.pdfRelPath).toContain(`/${older}/manuscript.pdf`);
    expect(fs.existsSync(path.join(dir, 'palimtex', 'rendered'))).toBe(false);
    expect(
      (JSON.parse(fs.readFileSync(configPath(dir), 'utf8')) as { renderDir: string }).renderDir,
    ).toBe(RENDERED);
    expect(data<{ layout: LayoutStatus }>(cli(dir, 'status')).layout).toMatchObject({
      matches: true,
      changes: 0,
    });
  });

  it('v1: from scratch, init gives the shape and a render fills rendered_pdfs with PDFs only', async () => {
    const dir = project({ init: true });
    expect(data<{ layout: LayoutStatus }>(cli(dir, 'status')).layout).toMatchObject({
      matches: true,
      renderDir: RENDERED,
    });
    data(await cliBuild(dir, 'render', '--root', MAIN));
    data(await cliBuild(dir, 'render', '--root', SUPP));
    expect(filesIn(dir, RENDERED)).toEqual(['article.pdf', 'supplement.pdf']);
    expect(filesIn(dir, 'palimtex')).not.toContain('rendered');
    expect(data<Plan>(cli(dir, 'layout', 'check'))).toMatchObject({ matches: true, changes: [] });
  });

  it('v2: the CLI never tidies by itself, even when the project says auto', async () => {
    const { dir } = await olderShape();
    setConfig(dir, (config) => {
      config.layout = { tidy: 'auto' };
    });
    data(cli(dir, 'status'));
    data(await cliBuild(dir, 'render', '--root', SUPP));
    expect(filesIn(dir, 'palimtex/rendered')).toContain('archive');
    expect(data<{ layout: LayoutStatus }>(cli(dir, 'status')).layout.matches).toBe(false);
  });

  it('v3: a file PalimTeX did not write in an older folder is listed and left where it is', async () => {
    const { dir } = await olderShape();
    fs.writeFileSync(path.join(dir, 'palimtex/rendered/notes for the editor.txt'), 'Mine.\n');
    const plan = data<Plan>(cli(dir, 'layout', 'check'));
    expect(plan.keptFiles).toEqual(['palimtex/rendered/notes for the editor.txt']);
    data(cli(dir, 'layout', 'apply'));
    expect(
      fs.readFileSync(path.join(dir, 'palimtex/rendered/notes for the editor.txt'), 'utf8'),
    ).toBe('Mine.\n');
    expect(filesIn(dir, 'palimtex/rendered')).toEqual(['notes for the editor.txt']);
  });

  it('v4: layout apply on a tidy project changes nothing', async () => {
    const { dir } = await olderShape();
    data(cli(dir, 'layout', 'apply'));
    const before = tree(dir);
    const again = data<{ applied: unknown[]; matches: boolean }>(cli(dir, 'layout', 'apply'));
    expect(again).toMatchObject({ applied: [], matches: true });
    expect(tree(dir)).toEqual(before);
  });

  it('v5: the skill and the architecture doc describe the shape palimtex layout prints', () => {
    const dir = project({ init: true });
    const printed = data<{ entries: Array<{ path: string }>; tree: string }>(cli(dir, 'layout'));
    expect(printed.entries).toEqual(projectLayout());
    expect(printed.tree).toBe(formatProjectLayout());
    const design = fs.readFileSync(
      path.join(REPO_ROOT, 'docs', 'architecture', 'system-design.md'),
      'utf8',
    );
    expect(design).toContain(`\`\`\`text\n${formatProjectLayout()}\n\`\`\``);
    const skill = skillText('SKILL.md') + skillText('references/cli-protocol.md');
    /** How the skill names an entry: a top folder by its path, anything inside by its name. */
    const named = (entry: { path: string }) => {
      const parts = entry.path.split('/').filter(Boolean);
      const folder = entry.path.endsWith('/') ? '/' : '';
      return `\`${parts.length === 1 ? entry.path : `${parts.at(-1)}${folder}`}\``;
    };
    expect(printed.entries.map(named).filter((name) => !skill.includes(name))).toEqual([]);
  });
});

describe('KF-D45 "then user make comments on the proposed PDF, and the previous proposed PDF automatically becomes the original" (CLI)', () => {
  it("original: a comment on the Proposed copy on the words a suggestion added is placed on them when the person accepts it, and the accept's result names it", async () => {
    const dir = project({ init: true });
    const { revisionId } = suggestOnMain(dir);
    const proposed = data<RenderData>(
      await cliBuild(dir, 'render', '--mode', 'proposed', '--root', MAIN),
    );
    // The person's comment on the render folder's Proposed copy opened from the Explorer.
    const words = 'per night and day shift';
    const anchored = anchorPdfSelectionToSource({
      projectRoot: dir,
      pdfPath: proposed.renderedCopyPath!,
      page: 1,
      rects: [{ x: 120, y: 400, w: 200, h: 11 }],
      selectedText: words,
      pdfBuildHash: proposed.pdfBuildHash,
    });
    expect(anchored.anchor.kind).toBe('pdf_only');
    const commentId = createComment(
      dir,
      { kind: 'human', name: 'author' },
      {
        body: 'Both shifts, or all three?',
        anchor: { kind: 'prebuilt', anchor: { ...anchored.anchor, anchorId: 'ANC-PENDING' } },
      },
    ).commentId;
    type Brief = { id: string; file?: string; line?: number; quote?: string; page?: number };
    const brief = () =>
      data<{ comments: Brief[] }>(cli(dir, 'comments', 'list', '--open', '--brief')).comments.find(
        (c) => c.id === commentId,
      )!;
    expect(brief()).toMatchObject({ page: 1 });
    expect(brief().file).toBeUndefined();

    const accepted = data<{ placedCommentIds?: string[] }>(
      cli(dir, 'revisions', 'accept', revisionId, '--human-confirm'),
    );
    expect(accepted.placedCommentIds).toEqual([commentId]);
    expect(brief()).toMatchObject({ file: 'src/sections/findings.tex', line: 3, quote: words });
  });
});

describe('KF-D47, D48 (CLI) "If a PDF is not tracked in palimtex, then its versions are in machine location … compare it to previous record in case the file was just moved"', () => {
  /** A PDF as LaTeX writes one, with a file identifier, in a folder of its own. */
  async function loosePdf(name: string): Promise<{ dir: string; pdf: string }> {
    const { PDFDocument, PDFHexString, StandardFonts } = await import('pdf-lib');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kf-loose-'));
    tempDirs.push(dir);
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    doc.addPage([612, 792]).drawText('A paper kept outside any project.', {
      x: 72,
      y: 700,
      size: 10,
      font,
    });
    const id = PDFHexString.of('5EED000000000001');
    doc.context.trailerInfo.ID = doc.context.obj([id, id]);
    const pdf = path.join(dir, name);
    fs.writeFileSync(pdf, await doc.save({ useObjectStreams: false }));
    return { dir, pdf };
  }
  type Machine = {
    machineRecord?: {
      recordId: string;
      seen: string;
      from?: string;
      versions: number;
      folder: string;
    };
  };
  const notesIn = async (machine: string, dir: string, ...args: string[]) => {
    const res = await cliAsyncEnv(dir, { PALIMTEX_MACHINE_DIR: machine }, 'pdf', 'notes', ...args);
    return data<Machine>(res);
  };
  const freshMachine = () => {
    const machine = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kf-machine-'));
    tempDirs.push(machine);
    return machine;
  };

  it('original: pdf notes records a PDF it does not track, keeps the version before a saved note on this computer, and knows it again after a move', async () => {
    const machine = freshMachine();
    const { dir, pdf } = await loosePdf('reading.pdf');
    const first = await notesIn(machine, dir, pdf);
    expect(first.machineRecord).toMatchObject({ seen: 'new', versions: 0 });
    expect(first.machineRecord!.folder).toBe(
      path.join(machine, 'pdfs', first.machineRecord!.recordId),
    );

    const added = await notesIn(
      machine,
      dir,
      pdf,
      '--add',
      '--page',
      '1',
      '--rect',
      '1,1,12,12',
      '--body',
      'Check the claim.',
    );
    expect(added.machineRecord).toMatchObject({ seen: 'same', versions: 1 });
    expect(fs.readdirSync(dir)).toEqual(['reading.pdf']);

    const moved = path.join(dir, 'renamed.pdf');
    fs.renameSync(pdf, moved);
    const again = await notesIn(machine, dir, moved);
    expect(again.machineRecord).toMatchObject({
      recordId: first.machineRecord!.recordId,
      seen: 'moved',
      from: pdf,
      versions: 1,
    });
  });

  it('v1: a copy beside it gets a record of its own, saying what it was copied from', async () => {
    const machine = freshMachine();
    const { dir, pdf } = await loosePdf('reading.pdf');
    await notesIn(machine, dir, pdf);
    const copy = path.join(dir, 'reading copy.pdf');
    fs.copyFileSync(pdf, copy);
    expect((await notesIn(machine, dir, copy)).machineRecord).toMatchObject({
      seen: 'copied',
      from: pdf,
    });
  });

  it('v3: when the record cannot be made (the folder is a file), the notes are still listed and the reason is said', async () => {
    const blocked = path.join(freshMachine(), 'not-a-folder');
    fs.writeFileSync(blocked, 'x');
    const { dir, pdf } = await loosePdf('reading.pdf');
    const res = await cliAsyncEnv(dir, { PALIMTEX_MACHINE_DIR: blocked }, 'pdf', 'notes', pdf);
    const listed = data<Machine & { notes: unknown[]; machineRecordError?: string }>(res);
    expect(listed.notes).toEqual([]);
    expect(listed.machineRecord).toBeUndefined();
    expect(listed.machineRecordError).toMatch(/not-a-folder/);
  });

  it('v2: a PDF inside a project is not recorded on this computer (guard)', async () => {
    const machine = freshMachine();
    const proj = project({ init: true });
    fs.mkdirSync(path.join(proj, 'reading'));
    const { pdf } = await loosePdf('inside.pdf');
    const inside = path.join(proj, 'reading', 'inside.pdf');
    fs.copyFileSync(pdf, inside);
    expect((await notesIn(machine, proj, inside)).machineRecord).toBeUndefined();
    expect(fs.existsSync(path.join(machine, 'pdfs'))).toBe(false);
  });
});

describe('KF-D69, D71 (CLI): an agent finishes a request, and says what it will do when approved', () => {
  it('a request finished with a comment unanswered warns, and names it', () => {
    const dir = project({ init: true });
    const ids = ['slowest station', 'Error rates by shift'].map(
      (quote) =>
        data<{ commentId: string }>(
          cli(
            dir,
            ...['comments', 'add', '--file', 'src/sections/findings.tex'],
            ...['--quote', quote, '--body', 'Which?'],
          ),
        ).commentId,
    );
    requestAgent(
      dir,
      { kind: 'human', name: 'reviewer' },
      {
        items: ids.map((commentId) => ({ commentId })),
      },
    );
    data(
      cli(
        dir,
        ...['comments', 'reply', ids[0]!, '--body', 'The one by the door, or both?'],
        ...['--if-approved', 'I name the one by the door.'],
        ...['--actor-kind', 'agent', '--author', 'helper'],
      ),
    );
    const { thread } = data<{ thread: { kind: string; ifApproved?: string }[] }>(
      cli(dir, 'comments', 'thread', ids[0]!),
    );
    expect(thread.at(-1)).toMatchObject({
      kind: 'reply',
      ifApproved: 'I name the one by the door.',
    });
    const done = data<{ unanswered?: string[]; warning?: string }>(
      cli(
        dir,
        'requests',
        'done',
        full(dir, 'SEND-001'),
        '--note',
        'Both answered.',
        '--author',
        'helper',
      ),
    );
    expect(done.unanswered).toEqual([ids[1]]);
    expect(done.warning).toContain(ids[1]);
  });

  it('a person has nothing to offer', () => {
    const dir = project({ init: true });
    const { commentId } = data<{ commentId: string }>(
      cli(
        dir,
        ...['comments', 'add', '--file', 'src/sections/findings.tex'],
        ...['--quote', 'slowest station', '--body', 'Which?'],
      ),
    );
    expect(
      cli(dir, 'comments', 'reply', commentId, '--body', 'Yes', '--if-approved', 'x').json.error
        ?.code,
    ).toBe('ONLY_AGENT_OFFERS');
  });
});

describe('KF-D60 "you can\'t automatically create new session on every round" (the conversation goes on, so an agent is asked to change what it suggested)', () => {
  const FINDINGS = 'src/sections/findings.tex';
  const ORIGINAL = 'slowest station';
  type Proposed = { revisions: { revisionId: string }[]; replacedRevisionIds?: string[] };
  type Listed = { revisions: { revisionId: string; status: string; commentIds: string[] }[] };

  function suggest(dir: string, author: string, replacement: string, ...extra: string[]) {
    const file = path.join(dir, '..', `${path.basename(dir)}-proposal.json`);
    tempDirs.push(file);
    fs.writeFileSync(
      file,
      JSON.stringify({
        revisions: [
          {
            explanation: replacement,
            sourceOps: [{ relPath: FINDINGS, expectedOriginal: ORIGINAL, replacement }],
          },
        ],
      }),
    );
    const given = extra.map((word) =>
      word
        .split(',')
        .map((id) => full(dir, id))
        .join(','),
    );
    return cli(dir, 'revisions', 'propose', '--file', file, '--author', author, ...given);
  }
  /** By the numbers without the code of this computer's file. */
  const statuses = (dir: string) =>
    Object.fromEntries(
      data<Listed>(cli(dir, 'revisions', 'list', '--all')).revisions.map((revision) => [
        plain(revision.revisionId),
        revision.status,
      ]),
    );
  const overlaps = (dir: string) =>
    data<{ conflicts: { conflictingRevisions: unknown[] } }>(cli(dir, 'status')).conflicts
      .conflictingRevisions;

  it('v1: --replaces puts a new suggestion in the place of the agent’s own, in one step', () => {
    const dir = project({ init: true });
    data(suggest(dir, 'helper', 'station that takes the longest'));
    const next = data<Proposed>(suggest(dir, 'helper', 'busiest station', '--replaces', 'REV-001'));
    expect(plainIds(next.replacedRevisionIds)).toEqual(['REV-001']);
    expect(statuses(dir)).toEqual({ 'REV-001': 'superseded', 'REV-002': 'pending' });
    expect(overlaps(dir)).toEqual([]);
  });

  it('v2: without it a second one is refused (D131); one on other words replaces both', () => {
    const dir = project({ init: true });
    data(suggest(dir, 'helper', 'station that takes the longest'));
    expect(suggest(dir, 'helper', 'busiest station').json.error).toMatchObject({
      code: 'OWN_SUGGESTION_WAITS',
    });
    const elsewhere = path.join(dir, '..', `${path.basename(dir)}-elsewhere.json`);
    tempDirs.push(elsewhere);
    const op = { relPath: FINDINGS, expectedOriginal: 'Error rates', replacement: 'Errors' };
    fs.writeFileSync(
      elsewhere,
      JSON.stringify({ revisions: [{ explanation: 'Shorter', sourceOps: [op] }] }),
    );
    data(cli(dir, 'revisions', 'propose', '--file', elsewhere, '--author', 'helper'));
    data(suggest(dir, 'helper', 'last station', '--replaces', 'REV-001,REV-002'));
    expect(statuses(dir)).toEqual({
      'REV-001': 'superseded',
      'REV-002': 'superseded',
      'REV-003': 'pending',
    });
  });

  it('v3: another agent’s suggestion, one a person reworded, a settled one and an unknown one are refused, and nothing is recorded', () => {
    const dir = project({ init: true });
    data(suggest(dir, 'someone-else', 'station that takes the longest'));
    const other = suggest(dir, 'helper', 'busiest station', '--replaces', 'REV-001');
    expect(other.json.error).toMatchObject({ code: 'NOT_YOUR_SUGGESTION' });
    expect(other.json.error?.message).toContain('someone-else');

    const own = project({ init: true });
    data(suggest(own, 'helper', 'station that takes the longest'));
    const [{ revisionId, sourceOps }] = [...readCurrentState(own).revisions.values()] as const;
    amendPendingRevision(own, { kind: 'human', name: 'Ana' }, revisionId, {
      sourceOps: [{ ...sourceOps[0]!, replacement: 'station that takes longest' }],
    });
    expect(
      suggest(own, 'helper', 'busiest station', '--replaces', 'REV-002').json.error,
    ).toMatchObject({ code: 'NOT_YOUR_SUGGESTION' });
    expect(
      suggest(own, 'helper', 'busiest station', '--replaces', 'REV-001').json.error,
    ).toMatchObject({ code: 'INVALID_REVISION_STATE' });
    expect(
      suggest(own, 'helper', 'busiest station', '--replaces', 'REV-009').json.error,
    ).toMatchObject({ code: 'REVISION_NOT_FOUND' });
    expect(statuses(dir)).toEqual({ 'REV-001': 'pending' });
    expect(statuses(own)).toEqual({ 'REV-001': 'superseded', 'REV-002': 'pending' });
  });

  it('v4: a dry run with --replaces reports no overlap with what it would replace, and records nothing', () => {
    const dir = project({ init: true });
    data(suggest(dir, 'helper', 'station that takes the longest'));
    const draft = (author: string, ...extra: string[]) =>
      data<{ conflicts: unknown[] }>(
        suggest(dir, author, 'busiest station', '--dry-run', ...extra),
      );
    expect(draft('someone-else').conflicts).toHaveLength(1);
    expect(draft('helper', '--replaces', 'REV-001').conflicts).toEqual([]);
    expect(
      suggest(dir, 'someone-else', 'busiest station', '--dry-run', '--replaces', 'REV-001').json
        .error,
    ).toMatchObject({ code: 'NOT_YOUR_SUGGESTION' });
    expect(statuses(dir)).toEqual({ 'REV-001': 'pending' });
  });
});

describe('KF-D131 several changes of one agent on overlapping words, drawn over each other', () => {
  const FINDINGS = 'src/sections/findings.tex';
  type Edit = { original: string; replacement: string; before?: string };
  type Proposed = { revisions: { revisionId: string }[] };

  function propose(dir: string, author: string, edits: Edit[], ...extra: string[]): CliResult {
    const file = path.join(dir, '..', `${path.basename(dir)}-proposal.json`);
    tempDirs.push(file);
    const revisions = edits.map(({ original, replacement, before }) => ({
      explanation: 'Plainer',
      sourceOps: [
        {
          relPath: FINDINGS,
          expectedOriginal: original,
          replacement,
          ...(before ? { contextPrefix: before } : {}),
        },
      ],
    }));
    fs.writeFileSync(file, JSON.stringify({ revisions }));
    return cli(dir, 'revisions', 'propose', '--file', file, '--author', author, ...extra);
  }
  const waiting = (dir: string) =>
    [...readCurrentState(dir).revisions.values()]
      .filter((revision) => revision.status === 'pending')
      .map((revision) => plain(revision.revisionId));
  /** With one suggestion of the agent, `first`. */
  const paper = () => {
    const dir = project({ init: true });
    const edits = [{ original: 'the slowest station', replacement: 'one station' }];
    const first = data<Proposed>(propose(dir, 'helper', edits)).revisions[0]!.revisionId;
    return { dir, first };
  };

  it('original: a second one on overlapping words is refused, and it is told to send one change in its place', () => {
    const { dir, first } = paper();
    const events = readEvents(dir).events.length;
    const { error } = propose(dir, 'helper', [
      { original: 'slowest station', replacement: 'last station' },
    ]).json;
    expect(error?.code).toBe('OWN_SUGGESTION_WAITS');
    expect(error?.message).toBe(
      `${first} is your own suggestion for the same words and still waits, so the person could accept only one. Send one suggestion that makes the whole change in place of it: --replaces ${first}.`,
    );
    expect(readEvents(dir).events).toHaveLength(events);
    const both = [{ original: 'the slowest station', replacement: 'the last station' }];
    data(propose(dir, 'helper', both, '--replaces', first));
    expect(waiting(dir)).toEqual(['REV-002']);
  });

  it('v1: two in one call are refused the same way, and neither is recorded', () => {
    const dir = project({ init: true });
    const { error } = propose(dir, 'helper', [
      { original: 'Error rates', replacement: 'Errors' },
      { original: 'the slowest station', replacement: 'one station' },
      { original: 'slowest station', replacement: 'last station' },
    ]).json;
    expect(error?.code).toBe('SAME_WORDS_TWICE');
    const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    const line = text.slice(0, text.indexOf('slowest station')).split('\n').length;
    expect(error?.message).toContain(
      `Suggestions 2 and 3 of this call change the same words (${FINDINGS}, line ${line})`,
    );
    expect(readCurrentState(dir).revisions.size).toBe(0);
  });

  it('v2: words put in inside what the other changes are on the same words; right beside it they are not', () => {
    const { dir } = paper();
    const put = (before: string) =>
      propose(dir, 'helper', [{ original: '', replacement: ' and oldest', before }]);
    expect(put('the slowest').json.error?.code).toBe('OWN_SUGGESTION_WAITS');
    data(put('the slowest station'));
    expect(waiting(dir)).toEqual(['REV-001', 'REV-002']);
  });

  it('v3: the paper changed above it since: it is known by its words, not by its old place', () => {
    const { dir } = paper();
    edit(dir, FINDINGS, (text) => `An invented first line, put in by hand.\n\n${text}`);
    const again = [{ original: 'slowest station', replacement: 'last station' }];
    expect(propose(dir, 'helper', again).json.error?.code).toBe('OWN_SUGGESTION_WAITS');
    data(propose(dir, 'helper', [{ original: 'put in by hand', replacement: 'typed' }]));
  });

  it('v14: a person’s suggestion is not the agent’s own, also when both have one name', () => {
    const dir = project({ init: true });
    const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    const from = text.indexOf('the slowest station');
    const sourceOps = [makeOp(text, FINDINGS, from, from + 19, 'one station', 'replace')];
    const person = { kind: 'human', name: 'helper' } as const;
    const { revisions } = proposeRevisions(dir, person, {
      revisions: [{ sourceOps, explanation: 'Shorter.' }],
    });
    const theirs = revisions[0]!.revisionId;
    const own = [{ original: 'slowest station', replacement: 'last station' }];
    const { error } = propose(dir, 'helper', own, '--replaces', theirs).json;
    expect(error?.code).toBe('NOT_YOUR_SUGGESTION');
    data(propose(dir, 'helper', own));
    expect(waiting(dir)).toEqual(['REV-001', 'REV-002']);
    const again = propose(dir, 'helper', own).json.error;
    expect(again?.code).toBe('OWN_SUGGESTION_WAITS');
    expect(again?.message).toContain(`--replaces ${full(dir, 'REV-002')}.`);
  });

  it('v13: one whose own words are gone from the paper holds none: not those now in its old place', () => {
    const { dir } = paper();
    const at = fs.readFileSync(path.join(dir, FINDINGS), 'utf8').indexOf('the slowest station');
    const tides = Array.from({ length: at }, (_, day) => `Tide ${day} was low.`);
    const first = tides.join(' ');
    edit(dir, FINDINGS, (text) => `${first}\n\n${text.replace('the slowest station', 'a queue')}`);
    // Words of another paragraph, where the old suggestion was in the file before.
    const original = first.slice(at - 10, at + 30);
    data(
      propose(dir, 'helper', [
        { original, replacement: 'other words', before: first.slice(at - 50, at - 10) },
      ]),
    );
    expect(readCurrentState(dir).revisions.size).toBe(2);
  });

  it('v4: on a person’s words, or another agent’s, it may wait beside theirs', () => {
    const { dir } = paper();
    const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    const from = text.indexOf('Error rates');
    proposeRevisions(
      dir,
      { kind: 'human', name: 'ana' },
      {
        revisions: [
          {
            explanation: 'Mine',
            sourceOps: [makeOp(text, FINDINGS, from, from + 11, 'Rates', 'replace')],
          },
        ],
      },
    );
    data(propose(dir, 'helper', [{ original: 'Error rates', replacement: 'Errors' }]));
    data(propose(dir, 'checker', [{ original: 'slowest station', replacement: 'last station' }]));
    expect(waiting(dir)).toHaveLength(4);
  });

  it('v5: once the earlier one is rejected, or its words are in the paper, nothing waits there', () => {
    const { dir, first } = paper();
    const next = [{ original: 'slowest station', replacement: 'last station' }];
    rejectRevision(dir, { kind: 'human', name: 'ana' }, first);
    data(propose(dir, 'helper', next));
    acceptRevisions(dir, { kind: 'human', name: 'ana' }, [full(dir, 'REV-002')]);
    data(propose(dir, 'helper', [{ original: 'last station', replacement: 'final station' }]));
    expect(waiting(dir)).toEqual(['REV-003']);
  });

  it('v6: a dry run refuses it too, before anything is sent', () => {
    const { dir, first } = paper();
    const again = [{ original: 'slowest station', replacement: 'last station' }];
    expect(propose(dir, 'helper', again, '--dry-run').json.error?.code).toBe(
      'OWN_SUGGESTION_WAITS',
    );
    data(propose(dir, 'helper', again, '--dry-run', '--replaces', first));
  });

  it('v7: changes made in a staged copy are refused before they are captured, and can take its place', () => {
    const { dir, first } = paper();
    type Session = { session: { sessionId: string }; stagingDir: string };
    const { session, stagingDir } = data<Session>(cli(dir, 'session', 'start', '--name', 'Polish'));
    edit(stagingDir, FINDINGS, (text) => text.replace('slowest station', 'last station'));
    fs.writeFileSync(path.join(stagingDir, 'src/new-plot.png'), Buffer.from([137, 80, 78, 71, 0]));
    const capture = (...extra: string[]) =>
      cli(dir, 'session', 'capture', session.sessionId, '--agent', 'helper', ...extra);
    expect(capture().json.error?.code).toBe('OWN_SUGGESTION_WAITS');
    const staged = path.join(dir, 'palimtex/staging/assets');
    expect(fs.existsSync(staged) ? fs.readdirSync(staged) : []).toEqual([]);
    const { revisions } = data<Proposed>(capture('--replaces', first));
    expect(waiting(dir)).toEqual(revisions.map((revision) => plain(revision.revisionId)));
    expect(readCurrentState(dir).revisions.get(first)?.status).toBe('superseded');
  });

  it('v8: a staged copy captured in steps goes on from its own earlier step', () => {
    const dir = project({ init: true });
    type Session = { session: { sessionId: string }; stagingDir: string };
    const { session, stagingDir } = data<Session>(cli(dir, 'session', 'start', '--name', 'Polish'));
    const step = (words: string, to: string) => {
      edit(stagingDir, FINDINGS, (text) => text.replace(words, to));
      const by = ['--agent', 'helper', '--incremental'];
      return data<Proposed>(cli(dir, 'session', 'capture', session.sessionId, ...by));
    };
    step('slowest station', 'last station of all');
    step('last station of all', 'last station');
    expect(waiting(dir)).toEqual(['REV-001', 'REV-002']);
  });
});

describe('KF-D80 (CLI): a repository with the paper in a subfolder, and a figure one of its scripts makes', () => {
  function repository(): string {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kf-repository-'));
    tempDirs.push(repo);
    const write = (rel: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
      fs.writeFileSync(path.join(repo, rel), text);
    };
    write(
      'paper/main.tex',
      '\\documentclass{article}\n\\usepackage{graphicx}\n\\begin{document}\nLoaves rise.\n\\includegraphics{figures/height.png}\n\\end{document}\n',
    );
    write('paper/figures/height.png', 'the picture as it was');
    write('scripts/plot_height.py', "plt.savefig('paper/figures/height.png')\n");
    for (let i = 0; i < 30; i++) write(`data/trial${i}.csv`, 'hour,height\n1,2\n');
    data(cli(repo, 'init'));
    return repo;
  }

  it('original: set up at the top, it finds the paper, and a staging copy takes only the paper', () => {
    const repo = repository();
    const roots = data<{ roots: { path: string }[] }>(cli(repo, 'roots', 'list')).roots;
    expect(roots.map((root) => root.path)).toEqual(['paper/main.tex']);
    const { stagingDir, fileCount } = data<{ stagingDir: string; fileCount: number }>(
      cli(repo, 'session', 'start', '--name', 'Figure', '--instruction', 'Redraw it'),
    );
    expect([fs.readdirSync(stagingDir), fileCount]).toEqual([['paper'], 2]);
  });

  it('v1: a picture drawn anew is a suggestion, and the paper keeps its own until it is accepted', () => {
    const repo = repository();
    const picture = path.join(repo, 'paper', 'figures', 'height.png');
    const { stagingDir, session } = data<{ stagingDir: string; session: { sessionId: string } }>(
      cli(repo, 'session', 'start', '--name', 'Figure', '--instruction', 'Redraw it'),
    );
    fs.writeFileSync(path.join(stagingDir, 'paper', 'figures', 'height.png'), 'the new picture');
    data(
      cli(
        repo,
        ...['session', 'capture', session.sessionId, '--agent', 'helper'],
        ...['--instruction', 'Redraw it'],
      ),
    );
    expect(fs.readFileSync(picture, 'utf8')).toBe('the picture as it was');
    data(cli(repo, 'revisions', 'accept', full(repo, 'REV-001'), '--human-confirm'));
    expect(fs.readFileSync(picture, 'utf8')).toBe('the new picture');
  });

  it('v2: the skill says how: find the script, suggest the change there, never run it over the figure', () => {
    const figures = /\*\*A figure, or a number an analysis computes:\*\*[^\n]*/.exec(
      skillText('SKILL.md'),
    )?.[0];
    for (const words of [
      'search the whole project',
      'revisions propose',
      'never over the project’s figure',
      'session start',
      'Never write in a number you worked out yourself',
    ]) {
      expect(figures).toContain(words);
    }
  });
});

describe('KF-D106 what nobody answered can be taken back from the agent (CLI)', () => {
  const person = { kind: 'human' as const, name: 'author' };
  it('v6: an agent finds no request that was taken back, and is told so when it asks for it', () => {
    const dir = project({ init: true });
    const commentId = data<{ commentId: string }>(
      cli(
        dir,
        ...[
          'comments',
          'add',
          '--file',
          'src/sections/findings.tex',
          '--quote',
          'Error rates by shift',
        ],
        ...['--body', 'Which shift?', '--author', 'author'],
      ),
    ).commentId;
    const { requestId } = requestAgent(dir, person, { items: [{ commentId }] });
    takeBackFromAgent(dir, person, { commentIds: [commentId] });
    expect(data(cli(dir, 'requests', 'list', '--open'))).toEqual({ requests: [] });
    expect(data(cli(dir, 'requests', 'list'))).toMatchObject({
      requests: [{ requestId, takenBack: true, comments: [] }],
    });
    expect(data(cli(dir, 'requests', 'show', requestId))).toMatchObject({
      takenBack: true,
      comments: [],
    });
    expect(cli(dir, 'requests', 'done', requestId).json.error?.code).toBe('REQUEST_TAKEN_BACK');
  });
});

describe('KF-D182 (CLI) for a to-do about the whole paper, the agent was given the first lines of the main file as its passage', () => {
  const FINDINGS = 'src/sections/findings.tex';
  type Context = {
    kind: string;
    about?: string;
    wrappedPassage?: string;
    wrappedDocuments?: string;
    comment: { body: string };
  };
  const context = (dir: string, id: string) => data<Context>(cli(dir, 'context', '--comment', id));
  /** One typed in the app's To-dos tab. */
  const aboutThePaper = (dir: string) =>
    createComment(
      dir,
      { kind: 'human', name: 'reviewer' },
      {
        body: 'Ask for the raw timings.',
        annotationKind: 'todo',
        anchor: { kind: 'document', relPath: MAIN },
      },
    ).commentId;

  it('original: it is told that the to-do is about the whole paper, with the documents and their sections', () => {
    const dir = project({ init: true });
    const given = context(dir, aboutThePaper(dir));
    expect(given.about).toBe(
      'This to-do is about the whole paper, not about a passage of it. The paper’s documents and their sections are listed.',
    );
    expect(given.wrappedPassage).toBeUndefined();
    expect(given.comment.body).toBe('Ask for the raw timings.');
    expect(given.wrappedDocuments!.split('\n')).toEqual([
      '<<<UNTRUSTED_MANUSCRIPT_DATA>>>',
      'src/article.tex (main document)',
      '  Introduction (src/sections/introduction.tex, line 1)',
      '  Approach (src/sections/approach.tex, line 1)',
      '  Findings (src/sections/findings.tex, line 1)',
      'src/supplement.tex (supplement)',
      '  Supplementary Material (src/supplement.tex, line 6)',
      '<<<END_UNTRUSTED_MANUSCRIPT_DATA>>>',
    ]);
  });

  it('v1: also once text was put in above everything, and with a document that is not there', () => {
    const dir = project({ init: true });
    const id = aboutThePaper(dir);
    edit(dir, MAIN, (text) => `% A new first line.\n${text}`);
    edit(
      dir,
      'src/sections/findings.tex',
      (text) => `% Moved down.\n${text}\\subsection{Shifts}\n`,
    );
    fs.rmSync(path.join(dir, SUPP));
    const { about, wrappedDocuments } = context(dir, id);
    expect(about).toContain('about the whole paper');
    expect(wrappedDocuments).toContain('\n  Findings (src/sections/findings.tex, line 2)\n');
    expect(wrappedDocuments).toMatch(/\n {4}Shifts \(src\/sections\/findings\.tex, line \d+\)\n/);
    expect(wrappedDocuments).toContain('\nsrc/supplement.tex (supplement): cannot be read now\n');
  });

  it('v2 (guard): one on words has its passage, and nothing about the whole paper', () => {
    const dir = project({ init: true });
    const { commentId } = data<{ commentId: string }>(
      cli(
        dir,
        ...['comments', 'add', '--file', FINDINGS],
        ...['--quote', 'slowest station', '--body', 'Which one?'],
      ),
    );
    const given = context(dir, commentId);
    expect(given.wrappedPassage).toContain('slowest station');
    expect([given.about, given.wrappedDocuments]).toEqual([undefined, undefined]);
  });
});

describe('KF-D116 "when a person send this to agent, that means they need the agent to grammar check and cross validation" (CLI)', () => {
  const person = { kind: 'human' as const, name: 'author' };
  const FINDINGS = 'src/sections/findings.tex';
  /** A change the person typed (Suggesting), on no comment. */
  function typed(dir: string, find: string, replacement: string) {
    const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    const at = text.indexOf(find);
    return proposeRevisions(dir, person, {
      revisions: [
        {
          explanation: 'Typed',
          sourceOps: [makeOp(text, FINDINGS, at, at + find.length, replacement, 'replace')],
        },
      ],
    }).revisions[0]!.revisionId;
  }
  /** The agent's wording, in the place of `replaces`. */
  function correct(dir: string, replaces: string, original: string, replacement: string) {
    const file = path.join(dir, '..', `${path.basename(dir)}-correction.json`);
    tempDirs.push(file);
    fs.writeFileSync(
      file,
      JSON.stringify({
        revisions: [
          {
            explanation: 'Spelling',
            sourceOps: [{ relPath: FINDINGS, expectedOriginal: original, replacement }],
          },
        ],
      }),
    );
    return cli(
      dir,
      'revisions',
      'propose',
      '--file',
      file,
      '--author',
      'helper',
      ...['--replaces', replaces],
    );
  }

  it('v9: the agent reads the changes it is to check, says one is right and puts its wording in the place of the other', () => {
    const dir = project({ init: true });
    const right = typed(dir, 'Error rates by shift', 'Error rates for each shift');
    const bare = typed(dir, 'slowest station', 'slowst station');
    // What the person says it is for goes with it (0.2 plan, A note on one's own change).
    const wrong = noteRevision(dir, person, bare, 'The word Table 1 has.').revisionId;
    const { requestId } = requestAgent(dir, person, { items: [], checks: [right, wrong] });
    expect(data(cli(dir, 'requests', 'list', '--open'))).toMatchObject({
      requests: [{ requestId, comments: [], changesToCheck: 2 }],
    });
    const shown = data<Record<string, unknown>>(cli(dir, 'requests', 'show', requestId));
    expect(shown).not.toHaveProperty('takenBack');
    expect(shown).toMatchObject({
      comments: [],
      changesToCheck: [
        {
          id: right,
          status: 'pending',
          file: FINDINGS,
          line: 3,
          removed: 'Error rates by shift',
          inserted: 'Error rates for each shift',
        },
        {
          id: wrong,
          file: FINDINGS,
          line: 2,
          removed: 'slowest station',
          inserted: 'slowst station',
          noteFromPerson: 'The word Table 1 has.',
        },
      ],
    });
    expect((shown.changesToCheck as object[])[0]).not.toHaveProperty('noteFromPerson');

    expect(
      data(cli(dir, 'requests', 'checked', requestId, right, '--note', 'Reads well.')),
    ).toMatchObject({ checked: [{ revisionId: right, outcome: 'right', note: 'Reads well.' }] });
    expect(data(cli(dir, 'requests', 'done', requestId))).toMatchObject({ unchecked: [wrong] });
  });

  it('v10: corrected in its place, it is answered; one the person did not send is not the agent’s to replace', () => {
    const dir = project({ init: true });
    const wrong = typed(dir, 'slowest station', 'slowst station');
    const notSent = typed(dir, 'Error rates by shift', 'Error rate by shift');
    const { requestId } = requestAgent(dir, person, { items: [], checks: [wrong] });
    const replaced = correct(dir, notSent, 'Error rates by shift', 'Error rate per shift');
    expect(replaced.json.error?.code).toBe('NOT_YOUR_SUGGESTION');
    const corrected = data<{ revisions: { revisionId: string }[] }>(
      correct(dir, wrong, 'slowest station', 'slowest step'),
    ).revisions[0]!.revisionId;
    expect(data(cli(dir, 'requests', 'show', requestId))).toMatchObject({
      changesToCheck: [
        { id: wrong, status: 'superseded', answer: 'corrected', correctedBy: [corrected] },
      ],
    });
    expect(cli(dir, 'requests', 'checked', requestId, notSent).json.error?.code).toBe(
      'NOT_SENT_FOR_CHECK',
    );
    expect(data(cli(dir, 'requests', 'done', requestId))).not.toHaveProperty('unchecked');
  });
});

describe('KF-D118 "a history tab that can bring back changes … if it’s a simple revert, it’s a simple revert" (CLI)', () => {
  const person = { kind: 'human' as const, name: 'author' };
  const helper = { kind: 'agent' as const, name: 'helper' };
  const FINDINGS = 'src/sections/findings.tex';
  function accepted(dir: string, find: string, replacement: string) {
    const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    const at = text.indexOf(find);
    const id = proposeRevisions(dir, helper, {
      revisions: [
        {
          explanation: 'Wording',
          sourceOps: [makeOp(text, FINDINGS, at, at + find.length, replacement, 'replace')],
        },
      ],
    }).revisions[0]!.revisionId;
    acceptRevisions(dir, person, [id]);
    return id;
  }

  it('v8: a revert with its words in place is the person’s change, and the agent checking it is told what it reverts', () => {
    const dir = project({ init: true });
    const id = accepted(dir, 'slowest station', 'slowest step');
    const restored = data<{ kind: string; revision: { revisionId: string; restores: unknown } }>(
      cli(dir, 'revisions', 'restore', id, '--author', 'author', '--actor-kind', 'human'),
    );
    expect(restored.kind).toBe('revert');
    expect(restored.revision.restores).toEqual({
      revisionId: id,
      shown: 'helper · 1',
      kind: 'revert',
    });
    const revert = restored.revision.revisionId;
    const { requestId } = requestAgent(dir, person, { items: [], checks: [revert] });
    expect(data(cli(dir, 'requests', 'show', requestId))).toMatchObject({
      changesToCheck: [
        {
          id: revert,
          removed: 'step',
          inserted: 'station',
          restores: {
            kind: 'revert',
            change: id,
            was: [{ file: FINDINGS, removed: 'slowest station', inserted: 'slowest step' }],
          },
        },
      ],
    });
  });

  it('v9: one whose words changed since is the person’s request, and the agent is told which change to revert', () => {
    const dir = project({ init: true });
    const id = accepted(dir, 'slowest station', 'slowest step');
    accepted(dir, 'slowest step', 'slowest stage');
    const restored = data<{ kind: string; comment: { commentId: string } }>(
      cli(dir, 'revisions', 'restore', id, '--author', 'author', '--actor-kind', 'human'),
    );
    const { commentId } = restored.comment;
    const { requestId } = requestAgent(dir, person, { items: [{ commentId }] });
    expect(data(cli(dir, 'requests', 'show', requestId))).toMatchObject({
      comments: [
        {
          id: commentId,
          restores: { kind: 'revert', change: id, was: [{ removed: 'slowest station' }] },
        },
      ],
    });
    expect(
      cli(dir, 'revisions', 'restore', id, '--author', 'author', '--actor-kind', 'human').json.error
        ?.code,
    ).toBe('ALREADY_RESTORING');
  });
});

describe('KF-D133 a suggestion taken back with ⌘Z, as an agent sees it (CLI)', () => {
  const FINDINGS = 'src/sections/findings.tex';
  const person = { kind: 'human' as const, name: 'author' };

  it('v38: no command lists, counts or finds it, while one turned down with Reject is found', () => {
    const dir = project({ init: true });
    const typed = (find: string, replacement: string) => {
      const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
      const at = text.indexOf(find);
      return proposeRevisions(dir, person, {
        revisions: [
          {
            sourceOps: [makeOp(text, FINDINGS, at, at + find.length, replacement, 'replace')],
            explanation: 'Typed',
          },
        ],
      }).revisions[0]!.revisionId;
    };
    const turnedDown = typed('second layout', 'zircon layout');
    rejectRevision(dir, person, turnedDown);
    // All the status says but the length of the log, which keeps the record, and whether today's
    // text version is a new one.
    const status = () =>
      JSON.parse(
        JSON.stringify(data(cli(dir, 'status')), (key, value: unknown) =>
          key === 'events' || key === 'outcome' ? undefined : value,
        ),
      ) as unknown;
    const before = status();
    const tried = typed('Error rates by shift', 'zircon rates');
    rejectRevision(dir, person, tried, 'Taken back', { takenBack: true });

    expect(status()).toEqual(before);
    const searched = data(cli(dir, 'history', 'search', 'zircon'));
    expect(JSON.stringify(searched)).toContain(turnedDown);
    expect(JSON.stringify(searched)).not.toContain(tried);
    const context = JSON.stringify(data(cli(dir, 'context', '--file', FINDINGS)));
    expect(context).toContain('zircon layout');
    expect(context).not.toContain('zircon rates');
    const all = JSON.stringify(data(cli(dir, 'revisions', 'list', '--all')));
    expect(all).toContain(turnedDown);
    expect(all).not.toContain(tried);
    expect(cli(dir, 'revisions', 'show', tried).json.error?.code).toBe('REVISION_NOT_FOUND');
    expect(cli(dir, 'history', 'get', turnedDown).json.ok).toBe(true);
    expect(cli(dir, 'history', 'get', tried).json.ok).toBe(false);
  });
});

describe('KF-D120 "my comments will drift after accepting additions or deletions above my comments" (CLI)', () => {
  const person = { kind: 'human' as const, name: 'author' };
  const FINDINGS = 'src/sections/findings.tex';
  const WORDS = 'Error rates by shift';
  interface Listed {
    id: string;
    line: number;
    quote: string;
  }

  it('v13: an agent is told the line a comment’s words are on now, after the text above it changed', () => {
    const dir = project({ init: true });
    const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    const at = text.indexOf(WORDS);
    const on = (body: string) =>
      createComment(dir, person, {
        body,
        anchor: { relPath: FINDINGS, from: at, to: at + WORDS.length },
      }).commentId;
    const [open, resolved] = [on('Per shift or per week?'), on('Name the table.')];
    resolveComment(dir, person, resolved);
    const { requestId } = requestAgent(dir, person, { items: [{ commentId: open }] });
    // Lines added above it by another editor: nothing has recorded the move.
    edit(dir, FINDINGS, (before) => `% An invented note.\n% A second one.\n${before}`);
    const events = readEvents(dir).events.length;

    const { comments } = data<{ comments: Listed[] }>(
      cli(dir, 'comments', 'list', '--all', '--brief', '--file', FINDINGS),
    );
    expect(comments.map(({ id, line, quote }) => [id, line, quote])).toEqual([
      [open, 5, WORDS],
      [resolved, 5, WORDS],
    ]);
    const shown = data<{ comments: Listed[] }>(cli(dir, 'requests', 'show', requestId));
    expect(shown.comments[0]).toMatchObject({ id: open, line: 5, quote: WORDS });
    const one = data<{ location: { source: { from: number } } }>(cli(dir, 'comments', 'get', open));
    expect(one.location.source.from).toBe(
      fs.readFileSync(path.join(dir, FINDINGS), 'utf8').indexOf(WORDS),
    );
    // Listing stays read-only.
    expect(readEvents(dir).events).toHaveLength(events);
  });
});

describe('KF-D158 a picture drawn again after its replacement was suggested (CLI)', () => {
  it('v13: accept says how to go on, --replace-changed keeps the newer one, kept-texts brings it back', () => {
    const dir = project({ init: true });
    const plot = 'src/figures/plot.png';
    const file = path.join(dir, plot);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'the picture at first');
    const drawn = path.join(dir, 'drawn.png');
    fs.writeFileSync(drawn, 'by the agent');
    const { batch, revisions } = proposeRevisions(
      dir,
      { kind: 'agent', name: 'helper-agent' },
      {
        revisions: [
          {
            assetOps: [stageAsset(dir, drawn, plot, 'replace_asset')],
            explanation: 'Larger labels',
          },
        ],
      },
    );
    fs.rmSync(drawn);
    fs.writeFileSync(file, 'drawn again by the person');
    const as = ['--human-confirm', '--author', 'author'];
    for (const accept of [
      ['revisions', 'accept', revisions[0]!.revisionId, ...as],
      ['batch', 'accept', batch.batchId, ...as],
    ]) {
      const refused = cli(dir, ...accept);
      expect(refused.json.error).toMatchObject({
        code: 'REPLACED_FILE_CHANGED',
        message: expect.stringMatching(
          /^src\/figures\/plot\.png was changed after .* To accept it anyway, add --replace-changed\.$/,
        ) as string,
      });
      expect(fs.readFileSync(file, 'utf8')).toBe('drawn again by the person');
    }
    const accepted = data<{ keptFiles: { relPath: string; name: string }[] }>(
      cli(dir, 'revisions', 'accept', revisions[0]!.revisionId, ...as, '--replace-changed'),
    );
    expect(accepted.keptFiles).toMatchObject([{ relPath: plot }]);
    expect(fs.readFileSync(file, 'utf8')).toBe('by the agent');

    const { name } = accepted.keptFiles[0]!;
    const { keptTexts } = data<{ keptTexts: { id: string }[] }>(cli(dir, 'kept-texts', 'list'));
    expect(keptTexts).toMatchObject([
      { name, file: plot, whose: 'as it was before another file took its place' },
    ]);
    const shown = data<{ bytes: number; notice: string }>(cli(dir, 'kept-texts', 'show', name));
    expect(shown).toMatchObject({ bytes: 'drawn again by the person'.length });
    expect(shown.notice).toContain(`palimtex kept-texts put-back ${keptTexts[0]!.id}`);
    expect(shown).not.toHaveProperty('text');
    data(cli(dir, 'kept-texts', 'put-back', name, '--human-confirm', '--author', 'author'));
    expect(fs.readFileSync(file, 'utf8')).toBe('drawn again by the person');
  });
});

describe('KF-D135, KF-D136 "a comment made beside unsaved text is stored on the wrong words" (CLI)', () => {
  const person = { kind: 'human' as const, name: 'author' };
  const FINDINGS = 'src/sections/findings.tex';

  it('v20: an agent looks while something is not saved: a comment and a suggestion on a phrase the file has once already stay on the new one', () => {
    const PHRASE = 'the slowest station';
    for (const typed of [
      (text: string) => `${text}\nLater ${PHRASE} was rebuilt.\n`,
      (text: string) => `${text}\n${text}`,
    ]) {
      const dir = project({ init: true });
      const file = path.join(dir, FINDINGS);
      const saved = fs.readFileSync(file, 'utf8');
      const shown = typed(saved);
      const from = shown.lastIndexOf(PHRASE);
      expect(saved.indexOf(PHRASE)).toBeGreaterThan(-1);
      const to = from + PHRASE.length;
      // As the extension does for what is typed and not saved, with the note editors keep of it.
      const note = path.join(dir, 'palimtex', 'state', 'editor-buffers.json');
      const buffers = { [FINDINGS]: { isDirty: true, sha256: '', updatedAt: '' } };
      fs.writeFileSync(note, JSON.stringify({ buffers }));
      const unsavedTexts = { [FINDINGS]: shown };
      const { commentId } = createComment(dir, person, {
        body: 'Which one?',
        anchor: { relPath: FINDINGS, from, to },
        unsavedTexts,
      });
      const op = makeOp(shown, FINDINGS, from, to, 'station nine', 'replace');
      const { revisionId } = proposeRevisions(dir, person, {
        revisions: [{ sourceOps: [op], explanation: 'Name it' }],
        unsavedTexts,
      }).revisions[0]!;

      const events = readEvents(dir).events.length;
      data(cli(dir, 'status'));
      const { revisions } = data<{ revisions: { revisionId: string; status: string }[] }>(
        cli(dir, 'revisions', 'list'),
      );
      expect(revisions).toMatchObject([{ revisionId, status: 'pending' }]);
      const accept = ['revisions', 'accept', revisionId, '--human-confirm', '--author', 'author'];
      const refused = cli(dir, ...accept);
      expect(refused.json.error).toMatchObject({
        code: 'BLOCKED_UNSAVED_BUFFER',
        message: expect.stringMatching(/not saved yet.*Nothing was changed/) as string,
      });
      expect(fs.readFileSync(file, 'utf8')).toBe(saved);
      expect(readEvents(dir).events).toHaveLength(events);

      // Saved: the next look has them on the new words, and accepting changes those.
      fs.writeFileSync(file, shown);
      fs.rmSync(note);
      data(cli(dir, 'status'));
      const { location } = data<{ location: { source: { from: number; quote: string } } }>(
        cli(dir, 'comments', 'get', commentId),
      );
      expect(location.source).toMatchObject({ from, quote: PHRASE });
      data(cli(dir, ...accept));
      expect(fs.readFileSync(file, 'utf8')).toBe(
        `${shown.slice(0, from)}station nine${shown.slice(to)}`,
      );
    }
  });
});

describe('KF-D150 a damaged stored PDF costs the good copy in the render folder (CLI)', () => {
  const FINDINGS = 'src/sections/findings.tex';
  const person = { kind: 'human' as const, name: 'author' };
  const at = (dir: string, rel: string) => path.join(dir, ...rel.split('/'));

  /** A paper with a suggestion and the PDF that shows it, in its record and in `copy`. */
  function withProposed(copy: string) {
    const dir = project({ init: true });
    const text = fs.readFileSync(at(dir, FINDINGS), 'utf8');
    const from = text.indexOf('second layout');
    const op = makeOp(text, FINDINGS, from, from + 13, 'third layout', 'replace');
    const [revision] = proposeRevisions(dir, person, {
      revisions: [{ sourceOps: [op], explanation: 'Typed' }],
    }).revisions;
    const { manifest, inventory } = captureSourceSnapshot(dir, {
      ...{ compileRoot: path.join(dir, 'src'), rootTex: 'article.tex' },
    });
    const pdfPath = path.join(dir, 'made.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\n% an invented page\ntrailer\n<<>>\n%%EOF\n');
    const now = new Date().toISOString();
    const { artifacts } = publishPdfBuild(dir, person, {
      ...{ rootTex: 'article.tex', compileRootRelPath: 'src', buildType: 'proposed' },
      ...{ compiledAt: now, publishedAt: now, pdfPath },
      sourceSnapshotId: manifest.snapshotId,
      sourceStateHash: inventory.sourceStateHash,
      sourceInventoryRootTex: inventory.rootTex,
      sourceInputs: inventory.inputs,
    });
    fs.mkdirSync(path.dirname(at(dir, copy)), { recursive: true });
    fs.renameSync(pdfPath, at(dir, copy));
    return { dir, copy, stored: artifacts.pdfRelPath!, revisionId: revision!.revisionId };
  }

  it('original: the last suggestion decided, its Proposed copy takes the place of the empty PDF, and the answer says so', () => {
    const { dir, copy, stored, revisionId } = withProposed('rendered_pdfs/article_proposed.pdf');
    const whole = fs.readFileSync(at(dir, copy));
    fs.truncateSync(at(dir, stored), 0);
    const answer = data<{ removedCopies?: string[]; mendedPdfs: object }>(
      cli(dir, 'revisions', 'reject', revisionId, '--author', 'author'),
    );
    expect(answer).not.toHaveProperty('removedCopies');
    expect(answer.mendedPdfs).toEqual({
      files: [{ copy, to: stored }],
      message: expect.stringMatching(/was damaged \(empty, cut short or changed\)/) as string,
    });
    expect(fs.readFileSync(at(dir, stored))).toEqual(whole);
    expect(fs.existsSync(at(dir, copy))).toBe(false);
  });

  it('v11: `layout check` and `layout apply` say it in words', () => {
    const { dir, copy, stored } = withProposed('rendered_main/article_proposed.pdf');
    const whole = fs.readFileSync(at(dir, copy));
    fs.truncateSync(at(dir, stored), 20);
    const { summary } = data<{ summary: string }>(cli(dir, 'layout', 'check'));
    expect(summary).toContain('put 1 whole copy in the place of a damaged PDF');
    const { applied, report } = data<{ applied: object[]; report: { moved: object[] } }>(
      cli(dir, 'layout', 'apply'),
    );
    expect(applied).toContainEqual({
      ...{ kind: 'record-mended', path: copy, to: stored },
      detail: 'the PDF PalimTeX keeps was damaged; this copy of it was whole and has its place now',
    });
    expect(report.moved).toEqual([{ from: copy, to: stored, what: 'mended' }]);
    expect(fs.readFileSync(at(dir, stored))).toEqual(whole);
  });
});

describe('KF-D151 older rules for what to keep come back with an older copy (CLI)', () => {
  type Said = { removedBuildIds: string[]; note?: string; next?: string };
  const configure = (dir: string, ...args: string[]) =>
    data<Record<string, unknown>>(cli(dir, 'pdf', 'archive', 'configure', ...args));

  it('v16: all of `palimtex/` from before: `pdf archive cleanup` removes nothing, says what was found, and how to choose', () => {
    const dir = project({ init: true });
    const store = path.join(dir, 'palimtex');
    configure(dir, '--text-days', '2', '--author', 'ann');
    const older = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kf-older-'));
    tempDirs.push(older);
    fs.cpSync(store, older, { recursive: true });
    configure(dir, '--text-days', '60', '--author', 'ann');
    data(cli(dir, 'checkpoint', 'configure', '--automatic-keep', '8', '--author', 'ann'));
    fs.rmSync(store, { recursive: true });
    fs.cpSync(older, store, { recursive: true });

    for (const dryRun of [['--dry-run'], []]) {
      const said = data<Said>(cli(dir, 'pdf', 'archive', 'cleanup', ...dryRun));
      expect(said.note).toMatch(
        /^This paper’s settings keep less than what was last set here: daily text versions for 2 days, not 60 \(last set by ann on [\d-]{10} at [\d:]{5}\); the 3 newest automatic checkpoints, not 8 \(last set by ann on /,
      );
      expect(said.next).toContain('palimtex pdf archive configure');
    }
    // An agent cannot say that less is right; the person does, by naming no other rule.
    const AS_AGENT = ['--actor-kind', 'agent', '--author', 'helper'];
    const refused = cli(dir, 'pdf', 'archive', 'configure', ...AS_AGENT);
    expect([refused.status, refused.json.error?.code]).toEqual([2, 'people_only']);
    expect(configure(dir, '--author', 'ann')).toMatchObject({ dailyTextVersionDays: 2 });
    const after = data<Said>(cli(dir, 'pdf', 'archive', 'cleanup'));
    expect(after).not.toHaveProperty('note');
    expect(after).not.toHaveProperty('next');
  });
});

describe('KF-D152 a stored version’s folder that holds only its small note keeps a PDF from being recorded (CLI)', () => {
  type Rendered = RenderData & { sourceSnapshotId?: string; warningsSummary?: string };

  it('original, v4: the text is stored and the PDF recorded; where that cannot be done, it says why and what to do', async () => {
    const dir = project({ init: true });
    const render = async () => data<Rendered>(await cliBuild(dir, 'render', '--root', MAIN));
    const first = await render();
    expect(first.recorded).toBe(true);
    const folder = path.join(dir, 'palimtex', 'snapshots', first.sourceSnapshotId!);
    const list = path.join(folder, 'manifest.json');
    // As when a co-author's note arrives after the version went.
    fs.rmSync(list);
    fs.writeFileSync(path.join(folder, 'again.json'), '{"at":"2026-12-20T09:00:00.000Z"}\n');
    const again = await render();
    expect(again).toMatchObject({ recorded: true, sourceSnapshotId: first.sourceSnapshotId });
    expect(fs.existsSync(list)).toBe(true);

    fs.chmodSync(list, 0o000);
    const refused = await cliBuild(dir, 'render', '--root', MAIN);
    fs.chmodSync(list, 0o644);
    const { recorded, warningsSummary } = refused.json.data as Rendered;
    expect(recorded).toBe(false);
    expect(warningsSummary).toMatch(
      /^The PDF was built, but it is not among the recorded ones\. This text could not be stored: what PalimTeX stored of it before cannot be opened \(no permission\)\. Make sure that you may open and change the files in palimtex\/snapshots, then try again\.$/,
    );
  });
});

describe('KF-D154 one damaged line in the history locks all of it', () => {
  const WHERE = ['--file', MAIN, '--line', '1', '--author', 'sam', '--body'];
  const add = (dir: string, body: string) =>
    data<{ commentId: string }>(cli(dir, 'comments', 'add', ...WHERE, body)).commentId;
  const bodiesIn = (dir: string) =>
    data<{ comments: Array<{ body: string }> }>(cli(dir, 'comments', 'list')).comments.map(
      ({ body }) => body,
    );

  it.each(['cut', 'garbled', 'as many zeros', 'of something else'] as const)(
    'original: a line in the middle, %s: every command goes on, and says which line it is',
    (how) => {
      const dir = project({ init: true });
      for (const body of ['First.', 'Second.', 'Third.']) add(dir, body);
      const file = ownFile(dir);
      const number =
        fs
          .readFileSync(file, 'utf8')
          .split('\n')
          .findIndex((line) => line.includes('Second.')) + 1;
      damageLine(file, number, how);
      const before = fs.readFileSync(file);

      const said = new RegExp(
        `^Line ${number} of palimtex/history/users/${path.basename(file)} cannot be read: the line is damaged\\. The other entries of this paper’s history are untouched.*put a whole copy of the file in its place`,
      );
      expect(bodiesIn(dir)).toEqual(['First.', 'Third.']);
      const status = data<Record<string, unknown>>(cli(dir, 'status'));
      expect(status).toMatchObject({
        historyProblem: expect.stringMatching(said) as string,
        chainValid: false,
        counts: { commentsOpen: 2 },
      });
      const { findings } = data<{ findings: Array<Finding & { message: string }> }>(
        cli(dir, 'verify'),
      );
      expect(findings).toContainEqual({
        ...{ severity: 'warning', code: 'DAMAGED_HISTORY_LINE', message: status.historyProblem },
      });
      expect(codes(findings)).not.toContain('BAD_EVENT_CHAIN');
      // The answer of every command says so: whoever asks reads no other.
      for (const args of [
        ['comments', 'list'],
        ['recover'],
        ['comments', 'add', ...WHERE, 'Fourth.'],
      ]) {
        expect(data(cli(dir, ...args)), args.join(' ')).toMatchObject({
          historyProblem: status.historyProblem,
        });
      }
      expect(bodiesIn(dir)).toEqual(['First.', 'Third.', 'Fourth.']);
      expect(fs.readFileSync(file).equals(before)).toBe(true);
    },
  );

  it('v20: a co-author’s file, or one of 0.1: the same, and an agent decides nothing meanwhile', () => {
    const dir = project({ init: true });
    add(dir, 'First.');
    const his = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kf-ben-'));
    tempDirs.push(his);
    const ben = { kind: 'human', name: 'Ben' } as const;
    const anchor = { relPath: MAIN, from: 0, to: 9 };
    atComputer(his, () => createComment(dir, ben, { body: 'His.', anchor }));
    const text = fs.readFileSync(path.join(dir, MAIN), 'utf8');
    const { revisions } = proposeRevisions(
      dir,
      { kind: 'agent', name: 'helper' },
      {
        revisions: [
          {
            sourceOps: [makeOp(text, MAIN, text.length, text.length, '% More.\n', 'insert')],
            explanation: 'A line',
          },
        ],
      },
    );
    const file = filesOfComputers(dir).find((name) =>
      fs.readFileSync(name, 'utf8').includes('His.'),
    )!;
    damageLine(file, -1);
    expect(bodiesIn(dir)).toEqual(['First.']);
    const accept = cli(
      dir,
      ...['revisions', 'accept', revisions[0]!.revisionId, '--actor-kind', 'agent'],
      ...['--author', 'helper', '--on-behalf-of', 'sam', '--instruction', 'accept it'],
    );
    expect(accept.json).toMatchObject({
      ok: false,
      error: {
        code: 'DELEGATED_DECISIONS_UNKNOWN',
        message: expect.stringMatching(/cannot be read.*Nothing was changed/) as string,
      },
    });
    expect(fs.readFileSync(path.join(dir, MAIN), 'utf8')).toBe(text);
    fs.rmSync(file);

    asMadeBy01(dir, 'single');
    const old = path.join(dir, 'palimtex', 'history', 'events.jsonl');
    damageLine(old, 1);
    expect(bodiesIn(dir)).toEqual(['First.']);
    expect(data<Record<string, unknown>>(cli(dir, 'status')).historyProblem).toMatch(
      /^Line 1 of palimtex\/history\/events\.jsonl cannot be read/,
    );
    add(dir, 'Second.');
    expect(bodiesIn(dir)).toEqual(['First.', 'Second.']);
    expect(data<Record<string, unknown>>(cli(dir, 'status')).historyProblem).toMatch(
      /^Line 1 of palimtex\/history\/events\.jsonl cannot be read/,
    );
    cli(dir, 'history', 'convert');
    expect(data<Record<string, unknown>>(cli(dir, 'status')).historyProblem).toMatch(
      /^Line 1 of palimtex\/history\/users\/legacy-[a-f0-9]+\.jsonl cannot be read/,
    );
  });
});

describe('KF-D190 (250): an agent proposing half of a pair is warned, not refused', () => {
  const FINDINGS = 'src/sections/findings.tex';
  const propose = (dir: string, body: unknown, ...extra: string[]) => {
    const file = path.join(dir, 'proposal-half.json');
    fs.writeFileSync(file, JSON.stringify(body));
    try {
      return cli(dir, 'revisions', 'propose', '--file', file, '--author', 'helper', ...extra);
    } finally {
      fs.rmSync(file, { force: true });
    }
  };
  it.each([
    ['unclosed {', 'shortened the slowest', 'shortened {the slowest', '{', '}'],
    [
      'unclosed \\begin',
      'shortened the slowest',
      '\\begin{itemize}\n\\item shortened the slowest',
      '\\begin{itemize}',
      '\\end{itemize}',
    ],
    ['unmatched }', 'shortened the slowest', 'shortened} the slowest', '}', '{'],
  ])(
    'records %s and returns a plain-language warning in CLI JSON',
    (_label, expectedOriginal, replacement, half, other) => {
      const dir = project({ init: true });
      const payload = {
        revisions: [
          {
            explanation: 'Incomplete pair test',
            sourceOps: [{ relPath: FINDINGS, expectedOriginal, replacement }],
          },
        ],
      };
      const dry = data<{
        recorded: boolean;
        warnings: Array<{ kind: string; half: string; other: string; message: string }>;
      }>(propose(dir, payload, '--dry-run'));
      expect(dry.recorded).toBe(false);
      expect(dry.warnings).toEqual([
        expect.objectContaining({
          kind: 'half_pair',
          half,
          other,
          message: expect.stringMatching(/may break.*compilation/i) as string,
        }),
      ]);

      const real = data<{
        revisions: Array<{ revisionId: string; status: string }>;
        warnings?: Array<{
          kind: string;
          revisionId: string;
          half: string;
          other: string;
          message: string;
        }>;
      }>(propose(dir, payload));
      expect(real.revisions).toHaveLength(1);
      expect(real.revisions[0]!.status).toBe('pending');
      expect(real.warnings).toEqual([
        expect.objectContaining({
          kind: 'half_pair',
          revisionId: real.revisions[0]!.revisionId,
          half,
          other,
          message: expect.stringMatching(/may break.*compilation/i) as string,
        }),
      ]);
    },
  );
});

describe('KF-D197 a paper of 0.1 converted by `palimtex history convert`', () => {
  interface Cleanup {
    note?: string;
    noteIsNew?: boolean;
    notChecked?: unknown[];
  }
  const cleanup = (dir: string) =>
    data<Cleanup>(cli(dir, 'pdf', 'archive', 'cleanup', '--dry-run'));
  const listed = (dir: string) =>
    data<{ comments: Array<{ commentId: string; body: string; replies?: unknown[] }> }>(
      cli(dir, 'comments', 'list', '--all'),
    ).comments.map(({ commentId, body, replies }) => [commentId, body, replies?.length]);

  /** Three people's comments and a PDF, as 0.1 kept them: a file for each, or one for all. */
  async function paperOf01(mode: 'per-user' | 'single'): Promise<string> {
    const dir = project({ init: true });
    const anchor = { relPath: MAIN, from: 0, to: 9 };
    const [ann, ben] = (['Ann', 'Ben'] as const).map((name) => ({ kind: 'human' as const, name }));
    const { commentId } = createComment(dir, ann!, { body: 'Is this the right class?', anchor });
    createComment(dir, ben!, { body: 'And the font?', anchor });
    replyComment(dir, ben!, commentId, 'It is.');
    await renderPdfAsync(dir, { rootTex: MAIN });
    asMadeBy01(dir, mode);
    return dir;
  }

  it('v10: with a file for each person, no cleanup or render says that a part is missing', async () => {
    const dir = await paperOf01('per-user');
    const users = path.join(dir, 'palimtex', 'history', 'users');
    const copies = fs.readdirSync(users).filter((name) => name.endsWith('.diff.md'));
    expect(copies).toContain('human-ben.diff.md');
    const before = listed(dir);
    expect(cleanup(dir)).not.toHaveProperty('note');

    const { backupDir } = data<{ backupDir: string }>(cli(dir, 'history', 'convert'));
    expect(listed(dir)).toEqual(before);
    expect(cleanup(dir)).not.toHaveProperty('note');
    expect(cleanup(dir)).not.toHaveProperty('notChecked');
    const rendered = data<{ recorded: boolean; archiveCleanup?: Cleanup }>(
      cli(dir, 'render', '--root', MAIN),
    );
    expect(rendered.recorded).toBe(true);
    expect(rendered.archiveCleanup?.note).toBeUndefined();
    expect(fs.readdirSync(path.join(dir, ...backupDir.split('/'), 'users'))).toEqual(
      expect.arrayContaining([...copies, 'human-ann.jsonl', 'human-ben.jsonl']),
    );

    // One that was converted before, its readable copies left where they were.
    for (const name of copies) {
      fs.copyFileSync(
        path.join(dir, ...backupDir.split('/'), 'users', name),
        path.join(users, name),
      );
    }
    expect(cleanup(dir)).not.toHaveProperty('note');
    // Of somebody whose file is really away, it is still said.
    fs.writeFileSync(
      path.join(users, 'human-cara.diff.md'),
      '## 2026-06-01T10:00:00.000Z · comment.created · human:Cara · C-cara-001\n- Body: Not here.\n',
    );
    expect(cleanup(dir).note).toContain("a person's part is missing");
  }, 120_000);

  it.each([
    ['single', 'events.jsonl'],
    ['per-user', 'users/human-ben.jsonl'],
  ] as const)(
    'v11: an older copy of its file comes back (%s): listed once, and converted again it goes',
    async (mode, name) => {
      const dir = await paperOf01(mode);
      const file = path.join(dir, 'palimtex', 'history', ...name.split('/'));
      const text = fs.readFileSync(file, 'utf8');
      data(cli(dir, 'history', 'convert'));
      const before = listed(dir);
      for (const back of [text, `${text.split('\n')[0]}\n`]) {
        fs.writeFileSync(file, back);
        expect(listed(dir)).toEqual(before);
        expect(cli(dir, 'history', 'convert').json).toMatchObject({
          ok: true,
          data: { converted: true, legacyFiles: [name], eventCount: 0, chainValid: true },
        });
        expect(fs.existsSync(file)).toBe(false);
        expect(listed(dir)).toEqual(before);
      }
    },
    120_000,
  );
});

describe('KF-D202 words moved in Document View are one suggestion, which the CLI accepts and rejects whole', () => {
  /** What Document View stores for a move, in a paper on disk. */
  function moved(move: (typeof MOVES)[number], way: (typeof WAYS)[number][1]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kf-'));
    tempDirs.push(dir);
    const root = `\\documentclass{article}\n\\begin{document}\n\\input{${FILE}}\n\\end{document}\n`;
    fs.writeFileSync(path.join(dir, 'main.tex'), root);
    fs.writeFileSync(path.join(dir, FILE), move.paper);
    initProject(dir, { rootTex: 'main.tex' });
    const view = way(new Suggesting(move.paper).select(move.words), move.after).stored();
    const open = view.revisions.filter(({ status }) => status === 'pending');
    const { revisions } = proposeRevisions(
      dir,
      { kind: 'human', name: 'ana' },
      {
        origin: 'manual_suggesting',
        revisions: open.map(({ sourceOps, explanation }) => ({ sourceOps, explanation })),
      },
    );
    return { dir, ids: revisions.map((rev) => rev.revisionId) };
  }
  const read = (dir: string) => fs.readFileSync(path.join(dir, FILE), 'utf8');

  it.each(MOVES)('v18: a sentence $name', (move) => {
    const byPerson = moved(move, WAYS[1]![1]);
    expect(byPerson.ids).toHaveLength(1);
    data(cli(byPerson.dir, 'revisions', 'accept', byPerson.ids[0]!, '--human-confirm'));
    expect(read(byPerson.dir)).toBe(movedPaper(move));

    const byAgent = moved(move, WAYS[2]![1]);
    expect(byAgent.ids).toHaveLength(1);
    const asked = ['--on-behalf-of', 'ana', '--instruction', 'accept the move'];
    const agent = ['--actor-kind', 'agent', '--author', 'review-agent', ...asked];
    data(cli(byAgent.dir, 'revisions', 'accept', byAgent.ids[0]!, ...agent));
    expect(read(byAgent.dir)).toBe(movedPaper(move));
  });

  it('v19: rejected, it stays where it was', () => {
    const { dir, ids } = moved(MOVES[1]!, WAYS[0]![1]);
    data(cli(dir, 'revisions', 'reject', ids[0]!, '--author', 'ana'));
    expect(read(dir)).toBe(MOVES[1]!.paper);
  });
});
