/**
 * Known failures, replayed the way they were reported: through the `palimtex` CLI on a
 * project shaped like the one they came from (tests/fixtures/two-doc-paper), each with
 * variations of the original conditions. Catalog: docs/known-failures.md.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type Anchor,
  anchorPdfSelectionToSource,
  captureSourceSnapshot,
  createComment,
  initProject,
  publishPdfBuild,
  recordPdfCommentDocuments,
  sha256,
  transact,
} from '@palimtex/core';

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
    const supp = data<{ ok: boolean; pdfPath: string }>(
      cli(dir, 'render', '--mode', 'canonical', '--root', SUPP),
    );
    expect(supp.ok).toBe(true);
    expect(path.basename(supp.pdfPath)).toMatch(/^supplement/);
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
    expect(fs.existsSync(path.join(dir, 'palimtex', 'rendered', 'supplement.pdf'))).toBe(true);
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

  it('v5: one backup per PDF: next to it outside a project, in palimtex/ storage inside one', async () => {
    const dir = looseDir();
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
    expect(fs.readdirSync(path.join(dir, '.palimtex-pdf-backups'))).toHaveLength(1);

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
  });
});

describe('KF-#8 resumes "two canonical resumes, each with full version control; a tailored copy generated per position keeps one copy"', () => {
  const RESUMES = fileURLToPath(new URL('../../../tests/fixtures/resume-set', import.meta.url));
  const A = 'fictional_resume.tex';
  const B = 'fictional_project_management_canonical.tex';
  const T = 'fictional_resume_tailored.tex';
  type Build = { build: { buildId: string; rootTex: string; buildType: string } };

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
    const rendered = path.join(dir, 'palimtex', 'rendered');
    expect(fs.existsSync(path.join(rendered, 'fictional_resume.pdf'))).toBe(true);
    expect(fs.existsSync(path.join(rendered, 'fictional_project_management_canonical.pdf'))).toBe(
      true,
    );
    const archived = fs
      .readdirSync(path.join(rendered, 'archive'))
      .flatMap((day) => fs.readdirSync(path.join(rendered, 'archive', day)));
    expect(
      archived.filter(
        (f) => f.startsWith('fictional_resume_') && !f.startsWith('fictional_resume_tailored'),
      ),
    ).toHaveLength(2);
    expect(
      archived.filter((f) => f.startsWith('fictional_project_management_canonical_')),
    ).toHaveLength(1);
  }, 180000);

  it('v4: the tailored copy, regenerated for a new posting, keeps exactly one PDF and no versions', () => {
    const dir = resumes();
    const first = render(dir, T);
    const latest = path.join(dir, 'palimtex', 'rendered', 'fictional_resume_tailored.pdf');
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
    const rendered = path.join(dir, 'palimtex', 'rendered');
    const tailoredFiles = fs
      .readdirSync(rendered, { recursive: true })
      .map(String)
      .filter((f) => f.includes('fictional_resume_tailored') && f.endsWith('.pdf'));
    expect(tailoredFiles).toEqual(['fictional_resume_tailored.pdf']);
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
  type Rev = { revisionId: string; status: string; conflictReason?: string };

  /** Propose ops the way an agent does: a JSON file with offsets into the current text. */
  function propose(
    dir: string,
    ops: Array<{ relPath: string; replacement: string; find?: string; after?: string }>,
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
      cli(dir, 'revisions', 'propose', '--file', file),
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
    expect(listed(dir).get(id!)).toMatchObject({ status: 'conflicting' });
    expect(listed(dir).get(id!)!.conflictReason).toMatch(/already/i);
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
    const [winner, loser] = propose(dir, [
      { relPath: FINDINGS, find: 'shortened the slowest', replacement: 'sped up the slowest' },
      { relPath: FINDINGS, find: 'slowest station', replacement: 'bottleneck station' },
    ]);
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
