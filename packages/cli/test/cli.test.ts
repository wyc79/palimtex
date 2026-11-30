import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { PDFArray, PDFDocument, PDFName, PDFString } from 'pdf-lib';
import { createComment, initProject, renderPdf, sha256 } from '@palimtex/core';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const CLI_BIN = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const BASIC_PAPER = fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url));
const TSC_BIN = createRequire(import.meta.url).resolve('typescript/bin/tsc');
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

const tempDirs: string[] = [];

function runCli(args: string[], cwd?: string): { status: number; json: Record<string, unknown> } {
  const res = spawnSync(process.execPath, [CLI_BIN, ...args], {
    cwd: cwd ?? REPO_ROOT,
    encoding: 'utf8',
  });
  const stdout = res.stdout.trim();
  if (!stdout) {
    throw new Error(`CLI produced empty stdout (exit=${res.status}): ${res.stderr}`);
  }
  return {
    status: res.status ?? 1,
    json: JSON.parse(stdout) as Record<string, unknown>,
  };
}

function snapshotCanonicalHashes(root: string): Map<string, string> {
  const hashes = new Map<string, string>();
  function walk(dir: string, relPrefix: string): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (relPrefix === '' && (entry.name === 'palimtex' || entry.name === '.git')) continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs, rel);
      } else if (entry.isFile()) {
        hashes.set(rel, sha256(fs.readFileSync(abs)));
      }
    }
  }
  walk(root, '');
  return hashes;
}

beforeAll(() => {
  execFileSync(process.execPath, [TSC_BIN, '-b', 'packages/core', 'packages/cli'], {
    cwd: REPO_ROOT,
    stdio: 'pipe',
  });
});

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('palimtex CLI end-to-end M1 acceptance (T1.9)', () => {
  it('returns exit code 4 (PROJECT_NOT_FOUND) outside an initialized project', () => {
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-empty-'));
    tempDirs.push(emptyDir);
    const res = runCli(['--project', emptyDir, 'status']);
    expect(res.status).toBe(4);
    expect(res.json.ok).toBe(false);
    expect((res.json.error as { code: string }).code).toBe('PROJECT_NOT_FOUND');
  });

  it('runs full dual-path review workflow, staging session, --human-confirm guard, history & verify', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-e2e-'));
    tempDirs.push(dir);
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    const hashesBefore = snapshotCanonicalHashes(dir);

    // 1. init with --git-policy ignore-all
    const initRes = runCli([
      '--project',
      dir,
      'init',
      '--git-policy',
      'ignore-all',
      '--start-round',
      'Round 1',
    ]);
    expect(initRes.status).toBe(0);
    expect(initRes.json.ok).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'palimtex', '.gitignore'), 'utf8')).toBe('*\n');

    // 2. status
    const stRes = runCli(['--project', dir, 'status']);
    expect(stRes.status).toBe(0);
    expect((stRes.json.data as { activeRoundId: string; chainValid: boolean }).activeRoundId).toBe(
      'R001',
    );
    expect((stRes.json.data as { chainValid: boolean }).chainValid).toBe(true);

    // 3. comments add (--quote and --line) + reply --needs-clarification
    const c1Res = runCli([
      '--project',
      dir,
      'comments',
      'add',
      '--file',
      'sections/introduction.tex',
      '--quote',
      'reconciling direct prose authoring',
      '--body',
      'Tighten phrasing in intro',
    ]);
    expect(c1Res.status).toBe(0);
    expect((c1Res.json.data as { commentId: string }).commentId).toBe('C001');

    const c2Res = runCli([
      '--project',
      dir,
      'comments',
      'add',
      '--file',
      'sections/related.tex',
      '--line',
      '1',
      '--body',
      'Check related work heading',
    ]);
    expect(c2Res.status).toBe(0);

    const listOpen = runCli(['--project', dir, 'comments', 'list', '--open']);
    expect((listOpen.json.data as { comments: unknown[] }).comments).toHaveLength(2);

    const replyRes = runCli([
      '--project',
      dir,
      'comments',
      'reply',
      'C001',
      '--body',
      'Keep formal tone?',
      '--needs-clarification',
      '--actor-kind',
      'agent',
      '--author',
      'claude',
    ]);
    expect(replyRes.status).toBe(0);
    expect((replyRes.json.data as { status: string }).status).toBe('needs_clarification');

    // 4. revisions validate & propose (ergonomic shorthand op)
    const proposalPath = path.join(dir, 'palimtex', 'proposal.json');
    fs.writeFileSync(
      proposalPath,
      JSON.stringify({
        batchName: 'Intro & Related polish',
        revisions: [
          {
            commentIds: ['C001'],
            sourceOps: [
              {
                relPath: 'sections/introduction.tex',
                expectedOriginal: 'reconciling direct prose authoring',
                replacement: 'unifying direct prose authoring',
              },
            ],
            explanation: 'Sharpen intro verb',
          },
          {
            commentIds: ['C002'],
            sourceOps: [
              {
                relPath: 'sections/related.tex',
                expectedOriginal: '\\section{Related Work}',
                replacement: '\\section{Prior Work}',
              },
            ],
            explanation: 'Rename heading',
          },
        ],
      }),
    );

    const valRes = runCli(['--project', dir, 'revisions', 'validate', '--file', proposalPath]);
    expect(valRes.status).toBe(0);
    expect((valRes.json.data as { ok: boolean; revisionCount: number }).revisionCount).toBe(2);

    const propRes = runCli(['--project', dir, 'revisions', 'propose', '--file', proposalPath]);
    expect(propRes.status).toBe(0);

    // Canonical still 100% untouched
    expect(snapshotCanonicalHashes(dir)).toEqual(hashesBefore);

    const showDiff = runCli(['--project', dir, 'revisions', 'show', 'REV-001', '--diff']);
    expect(showDiff.status).toBe(0);
    expect((showDiff.json.data as { diff: string }).diff).toContain(
      '-Collaborative academic writing in \\LaTeX{} requires reconciling direct prose authoring',
    );
    expect((showDiff.json.data as { diff: string }).diff).toContain(
      '+Collaborative academic writing in \\LaTeX{} requires unifying direct prose authoring',
    );

    // Unguarded accept MUST fail with exit code 2 (HUMAN_CONFIRM_REQUIRED)
    const unguardedAccept = runCli(['--project', dir, 'revisions', 'accept', 'REV-001']);
    expect(unguardedAccept.status).toBe(2);
    expect((unguardedAccept.json.error as { code: string }).code).toBe('HUMAN_CONFIRM_REQUIRED');
    expect(snapshotCanonicalHashes(dir)).toEqual(hashesBefore);

    // Human-confirmed accept + reject
    const acc1 = runCli(['--project', dir, 'revisions', 'accept', 'REV-001', '--human-confirm']);
    expect(acc1.status).toBe(0);
    expect(fs.readFileSync(path.join(dir, 'sections', 'introduction.tex'), 'utf8')).toContain(
      'unifying direct prose authoring',
    );

    const rej2 = runCli([
      '--project',
      dir,
      'revisions',
      'reject',
      'REV-002',
      '--reason',
      'Keep standard Related Work title',
    ]);
    expect(rej2.status).toBe(0);

    // 5. General-purpose staging session
    const sesStart = runCli([
      '--project',
      dir,
      'session',
      'start',
      '--name',
      'discussion-figure',
      '--agent',
      'codex',
    ]);
    expect(sesStart.status).toBe(0);
    const { session, stagingDir } = sesStart.json.data as {
      session: { sessionId: string };
      stagingDir: string;
    };

    const stgDisc = path.join(stagingDir, 'sections', 'discussion.tex');
    fs.writeFileSync(
      stgDisc,
      fs.readFileSync(stgDisc, 'utf8') +
        '\n\\begin{figure}[t]\\includegraphics{ablation}\\caption{Ablation.}\\end{figure}\n',
    );
    fs.appendFileSync(
      path.join(stagingDir, 'references.bib'),
      '\n@misc{agent2026,\n  title={Agent Staging},\n  year={2026}\n}\n',
    );
    fs.writeFileSync(path.join(stagingDir, 'figures', 'ablation.png'), PNG_BYTES);

    const hashesBeforeSessionAccept = snapshotCanonicalHashes(dir);

    const sesStatus = runCli(['--project', dir, 'session', 'status', session.sessionId]);
    expect(sesStatus.status).toBe(0);
    expect((sesStatus.json.data as { addedBinary: string[] }).addedBinary).toEqual([
      'figures/ablation.png',
    ]);

    const sesCap = runCli([
      '--project',
      dir,
      'session',
      'capture',
      session.sessionId,
      '--batch-name',
      'GP Ablation Batch',
    ]);
    expect(sesCap.status).toBe(0);
    const capBatchId = (sesCap.json.data as { batch: { batchId: string } }).batch.batchId;

    // Canonical still untouched after capture!
    expect(snapshotCanonicalHashes(dir)).toEqual(hashesBeforeSessionAccept);

    const batchDiff = runCli(['--project', dir, 'batch', 'show', capBatchId, '--diff']);
    expect(batchDiff.status).toBe(0);
    expect((batchDiff.json.data as { diff: string }).diff).toContain('figures/ablation.png');

    // Unguarded batch accept fails
    expect(runCli(['--project', dir, 'batch', 'accept', capBatchId]).status).toBe(2);

    // Human-confirmed batch accept commits .tex, .bib, and figures/ablation.png
    const batchAcc = runCli(['--project', dir, 'batch', 'accept', capBatchId, '--human-confirm']);
    expect(batchAcc.status).toBe(0);
    expect(fs.existsSync(path.join(dir, 'figures', 'ablation.png'))).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'references.bib'), 'utf8')).toContain('agent2026');

    // 6. Round 2 historical cross-check + verify
    expect(runCli(['--project', dir, 'round', 'complete']).status).toBe(0);
    expect(runCli(['--project', dir, 'round', 'start', '--name', 'Round 2']).status).toBe(0);

    const histSearch = runCli(['--project', dir, 'history', 'search', 'Related Work']);
    expect(histSearch.status).toBe(0);
    expect(
      (histSearch.json.data as { hits: Array<{ id: string; status: string }> }).hits.some(
        (h) => h.id === 'REV-002' && h.status === 'rejected',
      ),
    ).toBe(true);

    const ctxRes = runCli(['--project', dir, 'context', '--comment', 'C001']);
    expect(ctxRes.status).toBe(0);
    expect((ctxRes.json.data as { kind: string }).kind).toBe('comment');

    const verifyRes = runCli(['--project', dir, 'verify']);
    expect(verifyRes.status).toBe(0);
    expect((verifyRes.json.data as { ok: boolean }).ok).toBe(true);
  }, 20_000);

  it('imports external PDF reader annotations via "palimtex pdf import-annotations" and deduplicates repeats', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-cli-pdf-'));
    tempDirs.push(dir);
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });

    expect(runCli(['--project', dir, 'init', '--start-round', 'R1']).status).toBe(0);
    const rendered = renderPdf(dir, {
      mode: 'canonical',
      timestamp: false,
      persistShadowDir: true,
    });
    expect(rendered.ok).toBe(true);

    const pdfDoc = await PDFDocument.load(fs.readFileSync(rendered.pdfPath!));
    const page = pdfDoc.getPage(0);
    const { height } = page.getSize();
    const ctx = pdfDoc.context;
    const annots = PDFArray.withContext(ctx);
    annots.push(
      ctx.register(
        ctx.obj({
          Type: PDFName.of('Annot'),
          Subtype: PDFName.of('Text'),
          Rect: [72, height - 100, 92, height - 80],
          Contents: PDFString.of('CLI external PDF note'),
          T: PDFString.of('Reviewer1'),
          NM: PDFString.of('cli-note-1'),
        }),
      ),
    );
    page.node.set(PDFName.of('Annots'), annots);
    const annotatedPdf = path.join(dir, 'annotated.pdf');
    fs.writeFileSync(annotatedPdf, await pdfDoc.save());

    const import1 = runCli([
      '--project',
      dir,
      'pdf',
      'import-annotations',
      annotatedPdf,
      '--synctex',
      rendered.synctexPath!,
      '--author',
      'cli-user',
    ]);
    expect(import1.status).toBe(0);
    expect(
      (import1.json.data as { imported: unknown[]; skippedDuplicates: number }).imported,
    ).toHaveLength(1);

    const import2 = runCli([
      '--project',
      dir,
      'pdf',
      'import-annotations',
      annotatedPdf,
      '--synctex',
      rendered.synctexPath!,
    ]);
    expect(import2.status).toBe(0);
    expect(
      (import2.json.data as { imported: unknown[]; skippedDuplicates: number }).imported,
    ).toHaveLength(0);
    expect((import2.json.data as { skippedDuplicates: number }).skippedDuplicates).toBe(1);
  }, 45_000);

  it('excludes PDF reading highlights from default "comments list" and "status" open counts', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-cli-hl-'));
    tempDirs.push(dir);
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    initProject(dir, { rootTex: 'main.tex', gitPolicy: 'ignore-all' });

    const human = { kind: 'human' as const, name: 'reader' };
    createComment(dir, human, {
      body: '',
      annotationKind: 'highlight',
      anchor: {
        kind: 'pdf_only',
        pdf: { page: 1, rects: [{ x: 72, y: 100, w: 60, h: 12 }], selectedText: 'Highlighted' },
      },
    });
    createComment(dir, human, {
      body: 'Point comment beside Figure 1',
      anchor: {
        kind: 'pdf_only',
        pdf: {
          page: 1,
          rects: [{ x: 194, y: 194, w: 12, h: 12 }],
          isPoint: true,
          point: { x: 200, y: 200 },
        },
      },
    });

    const st = runCli(['--project', dir, 'status']);
    expect(st.status).toBe(0);
    expect(
      (st.json.data as { counts: { commentsOpen: number; highlightsTotal: number } }).counts,
    ).toMatchObject({
      commentsOpen: 1,
      highlightsTotal: 1,
    });

    const listDefault = runCli(['--project', dir, 'comments', 'list']);
    expect(listDefault.status).toBe(0);
    expect((listDefault.json.data as { comments: Array<{ body: string }> }).comments).toHaveLength(
      1,
    );
    expect((listDefault.json.data as { comments: Array<{ body: string }> }).comments[0]!.body).toBe(
      'Point comment beside Figure 1',
    );

    const listWithHl = runCli(['--project', dir, 'comments', 'list', '--include-highlights']);
    expect(listWithHl.status).toBe(0);
    expect((listWithHl.json.data as { comments: unknown[] }).comments).toHaveLength(2);
  });
});
