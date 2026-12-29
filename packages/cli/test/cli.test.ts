import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { PDFArray, PDFDocument, PDFName, PDFString } from 'pdf-lib';
import {
  acquireViewerLease,
  addCheckpoint,
  addNativePdfNote,
  anchorPdfSelectionToSource,
  captureSourceSnapshot,
  createComment,
  getSourceSnapshot,
  initProject,
  listDailyTextVersions,
  makeOp,
  proposeRevisions,
  publishPdfBuild,
  recordDailyTextVersions,
  renderPdf,
  renewViewerLease,
  resolveComment,
  restoreSnapshotFiles,
  setDisplayName,
  setProjectRoots,
  sha256,
  updateCheckpointSettings,
} from '@palimtex/core';
import { plain } from '../../core/test/support/numbers.js';
import { MACHINE_DIR_ENV } from '../../core/src/util/this-computer.js';
import { writeAs01 } from '../../core/test/support/history.js';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const CLI_BIN = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const BASIC_PAPER = fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url));
const TWO_DOC_PAPER = fileURLToPath(
  new URL('../../../tests/fixtures/two-doc-paper', import.meta.url),
);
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

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('palimtex CLI end-to-end M1 acceptance (T1.9)', () => {
  it('manages versioned PDF history, pinning, configuration, and cleanup', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-pdf-archive-cli-'));
    tempDirs.push(dir);
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    initProject(dir);
    const publish = (name: string, publishedAt: string) => {
      const snapshot = captureSourceSnapshot(dir, { rootTex: 'main.tex' });
      const artifactDir = path.join(dir, 'compiled', name);
      fs.mkdirSync(artifactDir, { recursive: true });
      const pdfPath = path.join(artifactDir, `${name}.pdf`);
      fs.writeFileSync(pdfPath, `%PDF-1.4\n${name}\n%%EOF\n`);
      return publishPdfBuild(
        dir,
        { kind: 'system', name: 'cli-test' },
        {
          rootTex: 'main.tex',
          buildType: 'canonical',
          compiledAt: publishedAt,
          publishedAt,
          sourceSnapshotId: snapshot.manifest.snapshotId,
          sourceStateHash: snapshot.inventory.sourceStateHash,
          pdfPath,
        },
      );
    };
    const old = publish('old', '2026-11-28T00:00:00.000Z');
    const latest = publish('latest', '2026-11-29T00:00:00.000Z');

    const configured = runCli([
      '--project',
      dir,
      'pdf',
      'archive',
      'configure',
      '--recent',
      '1',
      '--daily-days',
      '0',
    ]);
    expect(configured.status).toBe(0);
    expect(configured.json.data).toEqual({
      recentBuilds: 1,
      dailyCanonicalDays: 0,
      dailyTextVersionDays: 365,
      dailyCanonicalBefore: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      cleanup: 'automatic',
    });

    const history = runCli(['--project', dir, 'pdf', 'history']);
    expect(history.status).toBe(0);
    expect(
      (history.json.data as { builds: Array<{ build: { buildId: string } }> }).builds.map(
        (item) => item.build.buildId,
      ),
    ).toEqual([latest.buildId, old.buildId]);
    expect(
      (
        runCli(['--project', dir, 'pdf', 'info', old.buildId]).json.data as {
          artifactAvailability: string;
        }
      ).artifactAvailability,
    ).toBe('available');
    expect(
      (
        runCli(['--project', dir, 'pdf', 'context', old.buildId]).json.data as {
          sourceSnapshot: { snapshotId: string };
        }
      ).sourceSnapshot.snapshotId,
    ).toBe(old.sourceSnapshotId);

    expect(runCli(['--project', dir, 'pdf', 'pin', old.buildId]).status).toBe(0);
    const protectedPlan = runCli(['--project', dir, 'pdf', 'archive', 'cleanup', '--dry-run']).json
      .data as { eligibleBuilds: Array<{ buildId: string }> };
    expect(protectedPlan.eligibleBuilds).toEqual([]);
    expect(runCli(['--project', dir, 'pdf', 'unpin', old.buildId]).status).toBe(0);
    const proposalPath = path.join(dir, 'retain-build-proposal.json');
    fs.writeFileSync(
      proposalPath,
      JSON.stringify({
        revisions: [
          {
            explanation: 'Retain archived PDF evidence',
            retainedBuildIds: [old.buildId],
          },
        ],
      }),
    );
    expect(
      runCli(['--project', dir, 'revisions', 'propose', '--file', proposalPath, '--agent', 'codex'])
        .status,
    ).toBe(0);
    const revisionProtectedPlan = runCli([
      '--project',
      dir,
      'pdf',
      'archive',
      'cleanup',
      '--dry-run',
    ]).json.data as { eligibleBuilds: Array<{ buildId: string }> };
    expect(revisionProtectedPlan.eligibleBuilds).toEqual([]);

    const cleanup = runCli(['--project', dir, 'pdf', 'archive', 'cleanup', '--force', old.buildId]);
    expect(cleanup.status).toBe(0);
    const cleanupData = cleanup.json.data as {
      removedBuildIds: string[];
      forcedImpact: Array<{ buildId: string; reasons: Array<{ kind: string }> }>;
    };
    expect(cleanupData.removedBuildIds).toEqual([old.buildId]);
    expect(cleanupData.forcedImpact).toContainEqual(
      expect.objectContaining({
        buildId: old.buildId,
        reasons: expect.arrayContaining([expect.objectContaining({ kind: 'revision' })]),
      }),
    );
    const status = runCli(['--project', dir, 'pdf', 'archive', 'status']);
    expect((status.json.data as { stats: { removedBuilds: number } }).stats.removedBuilds).toBe(1);
    const extensionPackage = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'packages', 'extension', 'package.json'), 'utf8'),
    ) as {
      contributes: { configuration: { properties: Record<string, { default: number }> } };
    };
    expect(
      extensionPackage.contributes.configuration.properties['palimtex.pdfArchiveRecentBuilds']
        ?.default,
    ).toBe(10);
    expect(
      extensionPackage.contributes.configuration.properties['palimtex.pdfArchiveDailyCanonicalDays']
        ?.default,
    ).toBe(30);
  });

  it('reports the root .tex from config.json, also for projects set up outside the CLI (P6)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-status-root-'));
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(
      path.join(dir, 'src', 'main.tex'),
      '\\documentclass{article}\n\\begin{document}\nText.\n\\end{document}\n',
    );
    // The extension sets projects up without a project.initialized event.
    initProject(dir, { rootTex: 'src/main.tex' });
    const st = runCli(['--project', dir, 'status']);
    expect(st.status).toBe(0);
    expect(st.json.data).toMatchObject({ rootTex: 'src/main.tex', rootTexExists: true });

    const configPath = path.join(dir, 'palimtex', 'config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(configPath, JSON.stringify({ ...config, rootTex: 'missing.tex' }));
    expect(runCli(['--project', dir, 'status']).json.data).toMatchObject({
      rootTex: 'missing.tex',
      rootTexExists: false,
    });
  });

  it('lists PDF comments by PDF and page with a location summary (P15)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-pdf-list-'));
    tempDirs.push(dir);
    fs.writeFileSync(
      path.join(dir, 'main.tex'),
      '\\documentclass{article}\n\\begin{document}\nText.\n\\end{document}\n',
    );
    initProject(dir, { rootTex: 'main.tex' });
    const pdfPath = path.join(dir, 'exports', 'appendix.pdf');
    fs.mkdirSync(path.dirname(pdfPath), { recursive: true });
    fs.writeFileSync(pdfPath, '%PDF-1.4\n% external\ntrailer\n<<>>\n%%EOF\n');
    const { anchor } = anchorPdfSelectionToSource({
      projectRoot: dir,
      pdfPath,
      page: 5,
      rects: [{ x: 182.4, y: 245.2, w: 12, h: 12 }],
      isPointSelection: true,
      point: { x: 188.4, y: 251.2 },
      nearbyText: 'Figure 2 axis labels',
      pdfBuildHash: sha256(fs.readFileSync(pdfPath)),
    });
    const comment = createComment(
      dir,
      { kind: 'human', name: 'reader' },
      {
        body: 'Axis labels are too small.',
        anchor: { kind: 'prebuilt', anchor: { ...anchor, anchorId: 'ANC-PENDING' } },
      },
    );

    const listed = runCli([
      '--project',
      dir,
      'comments',
      'list',
      '--pdf',
      'exports/appendix.pdf',
      '--page',
      '5',
    ]);
    expect(listed.status).toBe(0);
    const items = (listed.json.data as { comments: Array<Record<string, unknown>> }).comments;
    expect(items.map((item) => item.commentId)).toEqual([comment.commentId]);
    expect(items[0]!.location).toMatchObject({
      reliability: 'pdf_only',
      pdf: {
        relPath: 'exports/appendix.pdf',
        page: 5,
        kind: 'point',
        nearbyText: 'Figure 2 axis labels',
        buildAssociation: 'untracked',
      },
    });
    for (const filter of [
      ['--pdf', 'other.pdf'],
      ['--page', '4'],
    ]) {
      const none = runCli(['--project', dir, 'comments', 'list', ...filter]);
      expect((none.json.data as { comments: unknown[] }).comments).toEqual([]);
    }
    const got = runCli(['--project', dir, 'comments', 'get', comment.commentId]);
    expect((got.json.data as { location: unknown }).location).toEqual(items[0]!.location);
  });

  it('sets up and checks a main document with a separate supplement (C)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-two-docs-'));
    tempDirs.push(dir);
    const doc = (body: string) =>
      `\\documentclass{article}\n\\begin{document}\n${body}\n\\bibliography{refs}\n\\end{document}\n`;
    fs.mkdirSync(path.join(dir, 'tex'));
    fs.writeFileSync(path.join(dir, 'tex', 'main.tex'), doc('See Supplementary Figure S4.'));
    fs.writeFileSync(
      path.join(dir, 'tex', 'supp.tex'),
      doc('\\begin{figure}\\caption{One.}\\end{figure}'),
    );
    fs.writeFileSync(path.join(dir, 'tex', 'refs.bib'), '@misc{a, title={A}}\n');
    fs.writeFileSync(path.join(dir, 'tex', 'extra.bib'), '@misc{b, title={B}}\n');

    const init = runCli([
      '--project',
      dir,
      'init',
      '--root',
      'tex/main.tex',
      '--supplement',
      'tex/supp.tex',
    ]);
    expect(init.status).toBe(0);
    const listed = runCli(['--project', dir, 'roots', 'list']).json.data as {
      roots: Array<{ path: string; role: string }>;
    };
    expect(listed.roots.map((r) => [r.path, r.role])).toEqual([
      ['tex/main.tex', 'main'],
      ['tex/supp.tex', 'supplement'],
    ]);
    expect(
      (runCli(['--project', dir, 'status']).json.data as { roots: unknown[] }).roots,
    ).toHaveLength(2);

    const verify = runCli(['--project', dir, 'verify']).json.data as {
      findings: Array<{ code: string }>;
      summary: { documents: Array<{ rootTex: string }> };
    };
    expect(verify.summary.documents.map((d) => d.rootTex)).toEqual([
      'tex/main.tex',
      'tex/supp.tex',
    ]);
    expect(verify.findings.map((f) => f.code)).toContain('SUPPLEMENT_REF_OUT_OF_RANGE');
    const onlySupp = runCli(['--project', dir, 'verify', '--root', 'tex/supp.tex']).json.data as {
      findings: Array<{ code: string }>;
    };
    expect(onlySupp.findings.map((f) => f.code)).not.toContain('SUPPLEMENT_REF_OUT_OF_RANGE');

    expect(
      (
        runCli(['--project', dir, 'roots', 'history', 'tex/supp.tex', 'latest-only']).json.data as {
          history: string;
        }
      ).history,
    ).toBe('latest-only');
    const connected = runCli([
      '--project',
      dir,
      'bib',
      'connect',
      'tex/extra.bib',
      '--root',
      'tex/supp.tex',
    ]);
    expect(connected.status).toBe(0);
    expect(
      (connected.json.data as { revisions: Array<{ sourceOps: Array<{ replacement: string }> }> })
        .revisions[0]!.sourceOps[0]!.replacement,
    ).toBe('\\bibliography{refs,extra}');
    const after = runCli(['--project', dir, 'roots', 'list']).json.data as {
      roots: Array<{ path: string; history?: string; bib?: string[] }>;
    };
    expect(after.roots[1]).toMatchObject({ history: 'latest-only', bib: ['tex/extra.bib'] });
  });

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
    expect(plain((stRes.json.data as { activeRoundId: string }).activeRoundId)).toBe('R001');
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
    const c1 = (c1Res.json.data as { commentId: string }).commentId;
    // The whole number, with the code of this computer's file in it.
    expect(c1).toMatch(/^C-[a-z0-9]{4}-001$/);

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
    const c2 = (c2Res.json.data as { commentId: string }).commentId;

    const listOpen = runCli(['--project', dir, 'comments', 'list', '--open']);
    expect((listOpen.json.data as { comments: unknown[] }).comments).toHaveLength(2);

    const replyRes = runCli([
      '--project',
      dir,
      'comments',
      'reply',
      c1,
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
            commentIds: [c1],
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
            commentIds: [c2],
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
    const [rev1, rev2] = (
      propRes.json.data as { revisions: Array<{ revisionId: string }> }
    ).revisions.map(({ revisionId }) => revisionId) as [string, string];

    // Canonical still 100% untouched
    expect(snapshotCanonicalHashes(dir)).toEqual(hashesBefore);

    const showDiff = runCli(['--project', dir, 'revisions', 'show', rev1, '--diff']);
    expect(showDiff.status).toBe(0);
    expect((showDiff.json.data as { diff: string }).diff).toContain(
      '-Collaborative academic writing in \\LaTeX{} requires reconciling direct prose authoring',
    );
    expect((showDiff.json.data as { diff: string }).diff).toContain(
      '+Collaborative academic writing in \\LaTeX{} requires unifying direct prose authoring',
    );

    // Unguarded accept MUST fail with exit code 2 (HUMAN_CONFIRM_REQUIRED)
    const unguardedAccept = runCli(['--project', dir, 'revisions', 'accept', rev1]);
    expect(unguardedAccept.status).toBe(2);
    expect((unguardedAccept.json.error as { code: string }).code).toBe('HUMAN_CONFIRM_REQUIRED');
    expect(snapshotCanonicalHashes(dir)).toEqual(hashesBefore);

    // Human-confirmed accept + reject
    const acc1 = runCli(['--project', dir, 'revisions', 'accept', rev1, '--human-confirm']);
    expect(acc1.status).toBe(0);
    expect(fs.readFileSync(path.join(dir, 'sections', 'introduction.tex'), 'utf8')).toContain(
      'unifying direct prose authoring',
    );

    const rej2 = runCli([
      '--project',
      dir,
      'revisions',
      'reject',
      rev2,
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
      '--comment',
      c1,
    ]);
    expect(sesCap.status).toBe(0);
    const capBatchId = (sesCap.json.data as { batch: { batchId: string } }).batch.batchId;
    const capRevisions = (sesCap.json.data as { revisions: Array<{ commentIds: string[] }> })
      .revisions;
    expect(capRevisions.every((revision) => revision.commentIds.includes(c1))).toBe(true);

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
    // Accepting it again has nothing to do, and says so with the same refusal each time
    const again = runCli(['--project', dir, 'batch', 'accept', capBatchId, '--human-confirm']);
    expect(again.status).toBe(2);
    expect(again.json).toMatchObject({
      ok: false,
      error: {
        code: 'NO_PENDING_REVISIONS',
        message: `Batch ${capBatchId} has no pending revisions.`,
        exitCode: 2,
      },
    });

    // 6. Round 2 historical cross-check + verify
    expect(runCli(['--project', dir, 'round', 'complete']).status).toBe(0);
    expect(runCli(['--project', dir, 'round', 'start', '--name', 'Round 2']).status).toBe(0);

    const histSearch = runCli(['--project', dir, 'history', 'search', 'Related Work']);
    expect(histSearch.status).toBe(0);
    expect(
      (histSearch.json.data as { hits: Array<{ id: string; status: string }> }).hits.some(
        (h) => h.id === rev2 && h.status === 'rejected',
      ),
    ).toBe(true);

    const ctxRes = runCli(['--project', dir, 'context', '--comment', c1]);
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

  it('"status" names an unsaved editor buffer under any open suggestion, conflicting included', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-cli-unsaved-'));
    tempDirs.push(dir);
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    initProject(dir, { rootTex: 'main.tex', gitPolicy: 'ignore-all' });
    const rel = 'sections/methods.tex';
    const abs = path.join(dir, rel);
    const text = fs.readFileSync(abs, 'utf8');
    const find = 'byte-exact concatenation';
    const from = text.indexOf(find);
    proposeRevisions(
      dir,
      { kind: 'human', name: 'alice' },
      {
        batchName: 'Reword',
        origin: 'manual_suggesting',
        revisions: [
          {
            sourceOps: [makeOp(text, rel, from, from + find.length, 'exact joining', 'replace')],
            explanation: 'Reword',
          },
        ],
      },
    );
    // Its text changes on disk (so it becomes conflicting), and then it is typed in, not saved:
    // nothing on it is judged until it is.
    fs.writeFileSync(abs, text.replace(find, 'lossless concatenation'));
    expect(runCli(['--project', dir, 'status']).status).toBe(0);
    fs.writeFileSync(
      path.join(dir, 'palimtex', 'state', 'editor-buffers.json'),
      JSON.stringify({ buffers: { [rel]: { isDirty: true } } }),
    );

    const st = runCli(['--project', dir, 'status']);
    expect(st.status).toBe(0);
    const data = st.json.data as {
      counts: { revisionsConflicting: number };
      conflicts: { unsavedBuffers: { blocked: boolean; dirtyPaths: string[] } };
    };
    expect(data.counts.revisionsConflicting).toBe(1);
    expect(data.conflicts.unsavedBuffers).toEqual({ blocked: true, dirtyPaths: [rel] });
  });

  it('to-dos: agents only tag comments, "todos list" lists them by document, "status" counts them (decisions 2, 6)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-cli-todos-'));
    tempDirs.push(dir);
    fs.cpSync(TWO_DOC_PAPER, dir, { recursive: true });
    const main = 'src/article.tex';
    const supp = 'src/supplement.tex';
    expect(runCli(['--project', dir, 'init', '--root', main, '--supplement', supp]).status).toBe(0);
    const findings = 'src/sections/findings.tex';

    // An agent tags a comment; it never becomes a to-do by itself.
    const tagged = runCli([
      '--project',
      dir,
      'comments',
      'add',
      '--file',
      findings,
      '--quote',
      'shortened the slowest station',
      '--body',
      'Which table shows this?',
      '--author',
      'claude',
      '--actor-kind',
      'agent',
      '--suggest-todo',
      'evidence',
    ]);
    expect(tagged.status).toBe(0);
    expect(tagged.json.data).toMatchObject({ suggestedTodoType: 'evidence' });
    expect((tagged.json.data as { annotationKind?: string }).annotationKind).toBeUndefined();
    const bad = runCli([
      '--project',
      dir,
      'comments',
      'add',
      '--file',
      findings,
      '--line',
      '2',
      '--body',
      'x',
      '--actor-kind',
      'agent',
      '--suggest-todo',
      'someday',
    ]);
    expect(bad.status).not.toBe(0);
    expect((bad.json.error as { code: string }).code).toBe('INVALID_TODO_TYPE');
    // An older agent comment marked with the prefix is listed as tagged too.
    const legacy = createComment(
      dir,
      { kind: 'agent', name: 'claude' },
      {
        body: 'To-do (verify): is S2 the right figure?',
        anchor: { relPath: findings, from: 60, to: 80 },
      },
    );
    const listed = runCli(['--project', dir, 'comments', 'list']);
    const byId = new Map(
      (
        listed.json.data as { comments: Array<{ commentId: string; suggestedTodoType?: string }> }
      ).comments.map((c) => [c.commentId, c.suggestedTodoType]),
    );
    expect(byId.get(legacy.commentId)).toBe('verify');

    // People make to-dos in the views; one per document, one of them done.
    const human = { kind: 'human' as const, name: 'author' };
    const suppText = fs.readFileSync(path.join(dir, supp), 'utf8');
    const at = suppText.indexOf('Error rate by shift');
    const mainTodo = createComment(dir, human, {
      body: 'Check the figure number.',
      annotationKind: 'todo',
      todoType: 'verify',
      anchor: { relPath: findings, from: 20, to: 40 },
    });
    const suppTodo = createComment(dir, human, {
      body: 'Add the shift count.',
      annotationKind: 'todo',
      todoType: 'write',
      anchor: { relPath: supp, from: at, to: at + 19 },
    });
    const doneTodo = createComment(dir, human, {
      body: '',
      annotationKind: 'todo',
      todoType: 'evidence',
      anchor: { relPath: findings, from: 90, to: 110 },
    });
    resolveComment(dir, human, doneTodo.commentId);

    type TodoList = {
      todos: Array<{ commentId: string; done: boolean; typeLabel: string; location: unknown }>;
      counts: { open: number; done: number };
    };
    const all = runCli(['--project', dir, 'todos', 'list']);
    expect(all.status).toBe(0);
    const allData = all.json.data as TodoList;
    expect(allData.todos.map((t) => [t.commentId, t.done, t.typeLabel])).toEqual([
      [mainTodo.commentId, false, 'Verify'],
      [suppTodo.commentId, false, 'Write more'],
      [doneTodo.commentId, true, 'Add evidence'],
    ]);
    expect(allData.counts).toEqual({ open: 2, done: 1 });
    expect(allData.todos[0]!.location).toMatchObject({ source: { relPath: findings } });
    const ids = (args: string[]) =>
      (runCli(['--project', dir, 'todos', 'list', ...args]).json.data as TodoList).todos.map(
        (t) => t.commentId,
      );
    expect(ids(['--open'])).toEqual([mainTodo.commentId, suppTodo.commentId]);
    expect(ids(['--done'])).toEqual([doneTodo.commentId]);
    // A PDF lists the to-dos of its document only.
    const suppPdf = path.join(dir, 'renders', 'supplement.pdf');
    fs.mkdirSync(path.dirname(suppPdf), { recursive: true });
    fs.writeFileSync(suppPdf, '%PDF-1.4\n% supplement\ntrailer\n<<>>\n%%EOF\n');
    expect(ids(['--pdf', 'renders/supplement.pdf'])).toEqual([suppTodo.commentId]);
    // That stand-in PDF cannot be parsed: no to-dos are read from inside it, and it says why.
    const byPdf = runCli(['--project', dir, 'todos', 'list', '--pdf', 'renders/supplement.pdf']);
    expect(byPdf.json.data).toMatchObject({ pdfTodos: [], counts: { open: 1, done: 0 } });
    expect((byPdf.json.data as { pdfTodosError?: string }).pdfTodosError).toBeTruthy();

    const st = runCli(['--project', dir, 'status']);
    expect((st.json.data as { counts: Record<string, number> }).counts).toMatchObject({
      todosOpen: 2,
      todosDone: 1,
    });
  });

  it('"pdf notes" reports to-dos saved in a PDF, and agents tag notes with --suggest-todo (decision 7)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-cli-pdf-todos-'));
    tempDirs.push(dir);
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    const pdf = path.join(dir, 'paper.pdf');
    fs.writeFileSync(pdf, await doc.save());
    await addNativePdfNote(pdf, {
      page: 1,
      rects: [{ x: 72, y: 72, w: 200, h: 12 }],
      kind: 'highlight',
      contents: 'Check this against the original.',
      author: 'reader',
      todo: { type: 'verify' },
    });

    const tagged = runCli([
      'pdf',
      'notes',
      pdf,
      '--add',
      '--page',
      '1',
      '--rect',
      '300,300,12,12',
      '--body',
      'Needs a source.',
      '--suggest-todo',
      'evidence',
    ]);
    expect(tagged.status).toBe(0);
    type Notes = {
      notes: Array<{
        contents: string;
        todo?: { type?: string; done: boolean };
        suggestedTodoType?: string;
      }>;
      todoCounts: { open: number; done: number };
    };
    const data = tagged.json.data as Notes;
    expect(data.notes.map((n) => [n.contents, n.todo, n.suggestedTodoType])).toEqual([
      ['Check this against the original.', { type: 'verify', done: false }, undefined],
      ['Needs a source.', undefined, 'evidence'],
    ]);
    expect(data.todoCounts).toEqual({ open: 1, done: 0 });

    // Without a project, "todos list --pdf" reads the PDF's own to-dos.
    const listed = runCli(['todos', 'list', '--pdf', pdf], dir);
    expect(listed.status).toBe(0);
    expect(listed.json.data).toMatchObject({
      todos: [],
      pdfTodos: [{ contents: 'Check this against the original.', todo: { type: 'verify' } }],
      counts: { open: 1, done: 0 },
    });
  });
});

describe('text versions (A1)', () => {
  it("status and render take the day's text version; versions list shows them with builds", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-text-versions-cli-'));
    tempDirs.push(dir);
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    initProject(dir);

    const first = runCli(['--project', dir, 'status']);
    expect(first.status).toBe(0);
    const [taken] = (first.json.data as { dailyTextVersions: Array<Record<string, string>> })
      .dailyTextVersions;
    expect(taken).toMatchObject({ rootTex: 'main.tex', outcome: 'created' });
    const today = taken!.date!;
    expect(
      (runCli(['--project', dir, 'status']).json.data as { dailyTextVersions: unknown[] })
        .dailyTextVersions,
    ).toEqual([expect.objectContaining({ outcome: 'unchanged', snapshotId: taken!.snapshotId })]);

    fs.appendFileSync(
      path.join(dir, 'sections', 'introduction.tex'),
      '\nA sentence written later.\n',
    );
    const rendered = runCli(['--project', dir, 'render', '--mode', 'canonical']);
    expect(rendered.status).toBe(0);
    const renderData = rendered.json.data as {
      buildId: string;
      dailyTextVersion: Record<string, string>;
    };
    expect(renderData.dailyTextVersion).toMatchObject({
      rootTex: 'main.tex',
      date: today,
      outcome: 'replaced',
    });

    const listed = runCli(['--project', dir, 'versions', 'list', '--root', 'main.tex']);
    expect(listed.status).toBe(0);
    const [doc] = (
      listed.json.data as {
        documents: Array<{
          rootTex: string;
          dailyVersions: Array<Record<string, unknown>>;
          builds: Array<Record<string, unknown>>;
        }>;
      }
    ).documents;
    expect(doc!.rootTex).toBe('main.tex');
    expect(doc!.dailyVersions).toEqual([
      expect.objectContaining({
        date: today,
        snapshotId: renderData.dailyTextVersion.snapshotId,
        figures: 2,
        figuresChanged: null,
        bytes: expect.any(Number),
      }),
    ]);
    expect(doc!.builds).toEqual([
      expect.objectContaining({ buildId: renderData.buildId, buildType: 'canonical', figures: 2 }),
    ]);

    // Rebuild the day's version: an ordinary recorded build that does not become the latest.
    const rebuilt = runCli([
      '--project',
      dir,
      'render',
      '--from-version',
      today,
      '--root',
      'main.tex',
    ]);
    expect(rebuilt.status).toBe(0);
    const rebuiltData = rebuilt.json.data as { buildId: string; ok: boolean; version: unknown };
    expect(rebuiltData).toMatchObject({
      ok: true,
      version: { date: today, snapshotId: renderData.dailyTextVersion.snapshotId },
    });
    const info = runCli(['--project', dir, 'pdf', 'info', rebuiltData.buildId]);
    expect(info.json.data).toMatchObject({
      isLatestForStream: false,
      build: { rebuiltFrom: { date: today }, buildType: 'canonical' },
    });

    expect(runCli(['--project', dir, 'render', '--from-version', '1999-01-01']).json).toMatchObject(
      {
        ok: false,
        error: { code: 'VERSION_NOT_FOUND' },
      },
    );
    for (const extra of [['--no-archive'], ['--mode', 'redline']]) {
      const refused = runCli(['--project', dir, 'render', '--from-version', today, ...extra]);
      expect(refused.status).toBe(2);
      expect(refused.json).toMatchObject({ ok: false });
    }
  }, 180_000);

  it('palimtex --version and -V still print the CLI version', () => {
    for (const flag of ['--version', '-V']) {
      const res = spawnSync(process.execPath, [CLI_BIN, flag], { encoding: 'utf8' });
      expect(res.status).toBe(0);
      expect(res.stdout.trim()).toBe('0.0.0');
    }
  });

  it('configures how many days of daily text versions are kept', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-text-days-cli-'));
    tempDirs.push(dir);
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    initProject(dir);
    const configured = runCli([
      '--project',
      dir,
      'pdf',
      'archive',
      'configure',
      '--text-days',
      '30',
    ]);
    expect(configured.status).toBe(0);
    expect(configured.json.data).toMatchObject({
      dailyTextVersionDays: 30,
      dailyCanonicalDays: 30,
    });
    expect(
      runCli(['--project', dir, 'pdf', 'archive', 'configure', '--text-days', '-1']).status,
    ).toBe(2);
  });
});

describe('pdf archive cleanup while a kept version cannot be read', () => {
  const MAIN = 'src/article.tex';
  const SECTION = path.join('sections', 'approach.tex');
  const OLD = 'Text that only the kept version has.';

  function paper(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-cleanup-cli-'));
    tempDirs.push(dir);
    fs.cpSync(TWO_DOC_PAPER, dir, { recursive: true });
    initProject(dir, { rootTex: MAIN });
    setProjectRoots(dir, [{ path: MAIN, role: 'main' }]);
    // No automatic checkpoint of the text of days ago: it would keep that text too.
    updateCheckpointSettings(dir, { automaticAfterDays: 0 });
    fs.appendFileSync(path.join(dir, 'src', SECTION), `\n${OLD}\n`);
    return dir;
  }
  const build = (dir: string) => {
    const compileRoot = path.join(dir, 'src');
    const snapshot = captureSourceSnapshot(dir, { compileRoot, rootTex: 'article.tex' });
    const pdfPath = path.join(compileRoot, 'compiled.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\ncompiled\n%%EOF\n');
    const at = new Date().toISOString();
    return publishPdfBuild(
      dir,
      { kind: 'system', name: 'cli-test' },
      {
        rootTex: 'article.tex',
        buildType: 'canonical',
        compiledAt: at,
        publishedAt: at,
        sourceSnapshotId: snapshot.manifest.snapshotId,
        sourceStateHash: snapshot.inventory.sourceStateHash,
        compileRootRelPath: 'src',
        pdfPath,
      },
    );
  };
  const KEPT: Record<string, (dir: string) => string> = {
    'daily text version': (dir) => {
      const now = new Date(Date.now() - 3 * 24 * 3_600_000);
      return recordDailyTextVersions(dir, { rootTex: MAIN, now })[0]!.snapshotId!;
    },
    checkpoint: (dir) =>
      addCheckpoint(dir, { kind: 'human', name: 'reviewer' }, { name: 'Sent out' }).documents[0]!
        .snapshotId,
    'stored build': (dir) => build(dir).sourceSnapshotId,
  };
  const UNREAD: Record<string, { why: string; damage: (file: string) => void }> = {
    missing: { why: 'not on this computer', damage: (file) => fs.rmSync(file) },
    'without permission': { why: 'no permission', damage: (file) => fs.chmodSync(file, 0o000) },
    'cut short': {
      why: 'damaged',
      damage: (file) => fs.truncateSync(file, fs.statSync(file).size >> 1),
    },
  };

  it.each(Object.keys(KEPT))('%s: its text is there again afterwards', (kind) => {
    const dir = paper();
    const snapshotId = KEPT[kind]!(dir);
    const section = path.join(dir, 'src', SECTION);
    fs.writeFileSync(section, fs.readFileSync(section, 'utf8').replace(OLD, 'Newer text.'));
    recordDailyTextVersions(dir, { rootTex: MAIN });
    build(dir);
    // Past the hour in which a stored file is left alone.
    const blobs = path.join(dir, 'palimtex', 'snapshots', 'blobs');
    const old = new Date(Date.now() - 2 * 3_600_000);
    const files = fs.readdirSync(blobs).sort();
    for (const name of files) fs.utimesSync(path.join(blobs, name), old, old);

    const rel = `palimtex/snapshots/${snapshotId}/manifest.json`;
    const manifest = path.join(dir, ...rel.split('/'));
    const whole = fs.readFileSync(manifest);
    for (const [name, { why, damage }] of Object.entries(UNREAD)) {
      damage(manifest);
      const notChecked = [{ what: 'stored_version', path: rel, why }];
      const planned = runCli(['--project', dir, 'pdf', 'archive', 'cleanup', '--dry-run']);
      expect(planned.json.data, name).toMatchObject({ unusedBlobs: 0, notChecked });
      const cleaned = runCli(['--project', dir, 'pdf', 'archive', 'cleanup']);
      expect(cleaned.status, name).toBe(0);
      expect(cleaned.json.data, name).toMatchObject({ removedBlobs: 0, notChecked });
      expect(fs.readdirSync(blobs).sort(), name).toEqual(files);
      fs.rmSync(manifest, { force: true });
      fs.writeFileSync(manifest, whole);
    }

    const target = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-restored-cli-'));
    tempDirs.push(target);
    expect(restoreSnapshotFiles(dir, snapshotId, target).unreadable).toEqual([]);
    expect(fs.readFileSync(path.join(target, SECTION), 'utf8')).toContain(OLD);
    const after = runCli(['--project', dir, 'pdf', 'archive', 'cleanup']);
    expect(after.json.data).not.toHaveProperty('notChecked');
    expect(fs.readdirSync(blobs).sort()).toEqual(files);
  });
});

describe('pdf archive held, put-back, empty and cleanup --as-it-is', () => {
  const MAIN = 'src/article.tex';
  const APPROACH = path.join('src', 'sections', 'approach.tex');
  type Data = Record<string, unknown>;

  /** A paper whose text of days ago is set aside; and the CLI run in it. */
  function paperWithHeld() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-held-cli-'));
    tempDirs.push(dir);
    fs.cpSync(TWO_DOC_PAPER, dir, { recursive: true });
    initProject(dir, { rootTex: MAIN });
    setProjectRoots(dir, [{ path: MAIN, role: 'main' }]);
    updateCheckpointSettings(dir, { automaticAfterDays: 0 });
    const run = (...args: string[]) => runCli(['--project', dir, 'pdf', 'archive', ...args]);
    for (const [text, days] of [
      ['Text of days ago.', 5],
      ['Newest text.', 0],
    ] as const) {
      fs.appendFileSync(path.join(dir, APPROACH), `\n${text}\n`);
      const now = new Date(Date.now() - days * 24 * 3_600_000);
      recordDailyTextVersions(dir, { rootTex: MAIN, now });
    }
    const [, day] = listDailyTextVersions(dir, MAIN);
    run('configure', '--text-days', '2');
    const cleaned = run('cleanup', '--author', 'Ann').json.data as Data;
    return { dir, run, day: day!, cleaned };
  }

  it('KF-D139 v16: while the app cleans the paper up, a cleanup asked for here is refused in words', () => {
    const { dir, run, day } = paperWithHeld();
    const lock = path.join(dir, 'palimtex', 'state', 'cleanup.lock');
    // The app is this program, which runs.
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    for (const args of [['cleanup'], ['put-back', day.date], ['empty', '--human-confirm']]) {
      const refused = run(...args);
      expect(refused.status, args[0]).toBe(3);
      expect(refused.json.error, args[0]).toMatchObject({
        code: 'LOCK_TIMEOUT',
        message: 'A cleanup of this paper is running. Try again when it is done.',
      });
    }
    expect(run('cleanup', '--dry-run').status).toBe(0);
    fs.rmSync(lock);
    expect(run('cleanup').status).toBe(0);
  });

  it('lists what a cleanup removed, puts a day back as a checkpoint, and says what is not held', () => {
    const { dir, run, day, cleaned } = paperWithHeld();
    expect(cleaned).toMatchObject({
      removedSnapshotIds: [day.snapshotId],
      heldBytes: expect.any(Number),
      freedBytes: 0,
    });
    const listed = run('held').json.data as { bytes: number; things: Data[] };
    expect(listed.things).toEqual([
      expect.objectContaining({
        what: 'text',
        id: day.date,
        rootTex: MAIN,
        why: 'rules',
        removedBy: 'Ann',
        daysLeft: 30,
      }),
    ]);
    expect(run('status').json.data).toMatchObject({ heldBytes: listed.bytes });

    const agent = ['--actor-kind', 'agent', '--author', 'helper'];
    expect(run('put-back', ...agent).status).toBe(2);
    const back = run('put-back', day.date, 'BLD-000009', '--root', MAIN, ...agent);
    expect(back.json.data).toMatchObject({ putBack: [day.date], notHeld: ['BLD-000009'] });
    const checkpoints = runCli(['--project', dir, 'checkpoint', 'list']).json.data as Data;
    expect(checkpoints.checkpoints).toMatchObject([
      { name: `Text of ${day.date}, put back`, author: 'helper' },
    ]);
    expect(run('held').json.data).toEqual({ bytes: expect.any(Number), things: [] });
    expect(run('cleanup').json.data).toMatchObject({ removedSnapshotIds: [] });
  });

  it('empties it for a person only; an agent is refused, also to go by what is here', () => {
    const { dir, run } = paperWithHeld();
    const agent = ['--actor-kind', 'agent', '--author', 'helper'];
    expect(run('empty').json.data).toMatchObject({ wouldDelete: { pdfs: 0, versions: 1 } });
    for (const args of [
      ['empty', '--human-confirm'],
      ['cleanup', '--as-it-is'],
    ]) {
      const refused = run(...args, ...agent);
      expect(refused.status).toBe(2);
      expect(refused.json.error).toMatchObject({ code: 'HELD_HUMAN_ONLY' });
    }
    expect((run('held').json.data as { things: unknown[] }).things).toHaveLength(1);
    const emptied = run('empty', '--human-confirm', '--author', 'Ann').json.data as Data;
    expect(emptied).toMatchObject({ deletedForGood: { versions: 1 } });
    expect(emptied.freedBytes).toBe((emptied.deletedForGood as Data).bytes);
    expect(run('held').json.data).toEqual({ bytes: 0, things: [] });
    const said = path.join(dir, 'palimtex', 'held', 'said');
    const [note] = fs.readdirSync(said);
    expect(fs.readFileSync(path.join(said, note!), 'utf8')).toContain('"name":"Ann"');
    expect(run('cleanup', '--as-it-is', '--author', 'Ann').status).toBe(0);
  });

  it('a version that is held is rebuilt, by its day, as if it had never gone', () => {
    const { dir, day } = paperWithHeld();
    const rebuilt = runCli([
      ...['--project', dir, 'render', '--from-version', day.date, '--root', MAIN],
    ]);
    expect(rebuilt.json.data).toMatchObject({
      ok: true,
      version: { date: day.date, snapshotId: day.snapshotId },
    });
  }, 120_000);
});

/* Papers for the cleanup after a render: the real CLI, TeX and git. */

const historyFilesOf = (dir: string) => {
  const users = path.join(dir, 'palimtex', 'history', 'users');
  return fs.existsSync(users) ? fs.readdirSync(users) : [];
};

function tempFolder(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** A paper; each command's result, its project named. */
function realPaper(...init: string[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-after-render-cli-'));
  tempDirs.push(dir);
  fs.cpSync(BASIC_PAPER, dir, { recursive: true });
  const run = async (...args: string[]) => (await runCliAsync(['--project', dir, ...args])).json;
  const elsewhere = tempFolder('palimtex-their-data-');
  /** The same from a co-author's computer, which has this very folder. */
  const ben = async (...args: string[]) =>
    (await runCliAsync(['--project', dir, ...args], undefined, { [MACHINE_DIR_ENV]: elsewhere }))
      .json;
  const git = (...args: string[]) => {
    const res = spawnSync(
      'git',
      ['-c', 'user.name=Test Writer', '-c', 'user.email=writer@example.invalid', ...args],
      { cwd: dir, encoding: 'utf8' },
    );
    expect(res.status, res.stderr).toBe(0);
    return res.stdout;
  };
  const main = path.join(dir, 'main.tex');
  const whole = fs.readFileSync(main, 'utf8');
  /** The paper ending with `text`. */
  const write = (text: string) =>
    fs.writeFileSync(main, whole.replace('\\end{document}', `${text}\n\\end{document}`));
  const start = async () => {
    expect(await run('init', ...init)).toMatchObject({ ok: true });
    // One PDF of each document is enough, so an old one is removed when it may be.
    await run('pdf', 'archive', 'configure', '--recent', '1', '--daily-days', '0');
    await run('checkpoint', 'configure', '--automatic-after-days', '0');
  };
  return { dir, run, ben, git, write, start };
}
const checkpointOf = (made: Record<string, unknown>) =>
  (
    made.data as {
      checkpoint: { documents: Array<{ snapshotId: string; buildId?: string }> };
    }
  ).checkpoint.documents[0]!;
/** Its text can be put back, and its PDF is there. */
function expectKept(dir: string, version: { snapshotId: string; buildId?: string }, text: string) {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-restored-cli-'));
  tempDirs.push(target);
  expect(restoreSnapshotFiles(dir, version.snapshotId, target).unreadable).toEqual([]);
  expect(fs.readFileSync(path.join(target, 'main.tex'), 'utf8')).toContain(text);
  expect(version.buildId).toBeTruthy();
  const pdfs = fs
    .readdirSync(path.join(dir, 'palimtex', 'build', 'archive'), { recursive: true })
    .map(String);
  expect(pdfs.some((file) => file.endsWith(path.join(version.buildId!, 'manuscript.pdf')))).toBe(
    true,
  );
}
/** Stored files are left alone for an hour: they are older now. */
function anHourLater(dir: string) {
  const blobs = path.join(dir, 'palimtex', 'snapshots', 'blobs');
  const old = new Date(Date.now() - 2 * 3_600_000);
  for (const name of fs.readdirSync(blobs)) fs.utimesSync(path.join(blobs, name), old, old);
}

describe('the cleanup after a render, with git branches and co-authors', () => {
  it('renders on another git branch leave the checkpoint of the first one', async () => {
    const { dir, run, git, write, start } = realPaper();
    await start();
    await run('render');
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('commit', '-q', '-m', 'Start');
    git('switch', '-q', '-c', 'submission');
    write('Text as submitted.');
    const sent = checkpointOf(await run('checkpoint', 'add', 'Sent out'));
    git('commit', '-q', '-a', '-m', 'Submitted');

    git('switch', '-q', 'main');
    for (const text of ['Work goes on.', 'And on.', 'And further.']) {
      write(text);
      anHourLater(dir);
      await run('render');
    }
    git('stash', '-q');
    git('switch', '-q', 'submission');
    expectKept(dir, sent, 'Text as submitted.');
    // The cleanup went on meanwhile: of the PDFs made on main only the newest is left. No
    // number was given twice, on either branch.
    const pdfs = fs
      .readdirSync(path.join(dir, 'palimtex', 'build', 'archive'), { recursive: true })
      .map((file) => path.basename(String(file)))
      .filter((name) => name.startsWith('BLD-'));
    expect(pdfs.map(plain).sort()).toEqual(['BLD-000001', 'BLD-000002', 'BLD-000005']);
  }, 180_000);

  it("a co-author's part of the history away for one render leaves their checkpoint", async () => {
    const { dir, run, ben, write, start } = realPaper();
    await start();
    await run('render');
    const mine = historyFilesOf(dir);
    write("Ben's text.");
    const sent = checkpointOf(await ben('checkpoint', 'add', 'Sent out', '--author', 'Ben'));
    const [file, ...more] = historyFilesOf(dir).filter((name) => !mine.includes(name));
    expect(more).toEqual([]);
    const theirs = path.join(dir, 'palimtex', 'history', 'users', file!);
    write('Newer text.');
    await run('render');
    fs.renameSync(theirs, path.join(os.tmpdir(), `${path.basename(dir)}.away`));
    write('Newest text.');
    anHourLater(dir);
    const rendered = await run('render');
    fs.renameSync(path.join(os.tmpdir(), `${path.basename(dir)}.away`), theirs);
    expect(rendered).toMatchObject({ ok: true });
    expectKept(dir, sent, "Ben's text.");
  }, 180_000);

  it('a checkpoint deleted on one branch: its text is held there, and back on the other; git sees nothing of it', async () => {
    const { dir, run, git, write, start } = realPaper();
    await start();
    git('init', '-q', '-b', 'main');
    write('Text sent out.');
    const sent = checkpointOf(await run('checkpoint', 'add', 'Sent out'));
    write('Work goes on.');
    await run('render');
    git('add', '-A');
    git('commit', '-q', '-m', 'Sent');
    git('branch', 'submission');
    await run('checkpoint', 'delete', 'Sent out');
    await run('pdf', 'archive', 'configure', '--recent', '1', '--daily-days', '0');
    git('commit', '-q', '-a', '-m', 'Not needed');
    // Nothing here knows of the other branch any more: a person goes by what is here.
    anHourLater(dir);
    await run('pdf', 'archive', 'cleanup', '--as-it-is');
    anHourLater(dir);
    await run('pdf', 'archive', 'cleanup');
    expect(getSourceSnapshot(dir, sent.snapshotId)).toBeNull();
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', 'After the cleanup');
    expect(git('ls-files', 'palimtex')).not.toContain('held');

    git('switch', '-q', 'submission');
    await run('pdf', 'archive', 'cleanup');
    expectKept(dir, sent, 'Text sent out.');
  }, 180_000);

  it('two branches that git merges by itself leave the checkpoint of each', async () => {
    const { dir, run, git, write, start } = realPaper();
    await start();
    await run('render');
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('commit', '-q', '-m', 'Start');
    git('switch', '-q', '-c', 'submission');
    write('Text as submitted.');
    const sent = checkpointOf(await run('checkpoint', 'add', 'Sent out'));
    git('add', '-A');
    git('commit', '-q', '-m', 'Submitted');

    git('switch', '-q', 'main');
    write('Text for the talk.');
    await run('render');
    const talk = checkpointOf(await run('checkpoint', 'add', 'For the talk'));
    git('add', '-A');
    git('commit', '-q', '-m', 'Talk');
    // Both changed the last line of the paper; nothing else has to be joined by hand.
    git('merge', '-q', '--no-edit', '-X', 'ours', 'submission');
    for (const text of ['Work goes on.', 'And on.']) {
      write(text);
      anHourLater(dir);
      await run('render');
    }
    expectKept(dir, sent, 'Text as submitted.');
    expectKept(dir, talk, 'Text for the talk.');
  }, 180_000);
});

describe('a synced folder that is a little behind, or has an older copy of a record', () => {
  const store = (dir: string, ...rel: string[]) => path.join(dir, 'palimtex', ...rel);
  /** The same paper on a co-author's computer. */
  function onTheOther(dir: string) {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-other-cli-'));
    tempDirs.push(other);
    fs.cpSync(dir, other, { recursive: true });
    const run = async (...args: string[]) =>
      (await runCliAsync(['--project', other, ...args])).json;
    return { other, run };
  }
  const arrives = (from: string, to: string, ...rel: string[]) =>
    fs.cpSync(store(from, ...rel), store(to, ...rel), { recursive: true });

  it.each(['one more file', 'a conflict copy'])(
    'the text of a co-author’s checkpoint has arrived, the history not yet: it comes as %s',
    async (as) => {
      const { dir, run, write, start } = realPaper();
      await start();
      await run('render');
      await run('pdf', 'archive', 'cleanup');
      const mine = historyFilesOf(dir);
      const { other, run: ben } = onTheOther(dir);
      const text = "Ben's text.";
      fs.appendFileSync(path.join(other, 'main.tex'), `% ${text}\n`);
      const sent = checkpointOf(await ben('checkpoint', 'add', 'Sent out', '--author', 'Ben'));

      arrives(other, dir, 'snapshots');
      write('Mine goes on.');
      anHourLater(dir);
      expect(await run('render')).toMatchObject({ ok: true });
      // The rest arrives.
      const [file, ...more] = historyFilesOf(other).filter((name) => !mine.includes(name));
      expect(more).toEqual([]);
      const name = as === 'one more file' ? file! : file!.replace('.jsonl', ' (1).jsonl');
      fs.cpSync(store(other, 'history', 'users', file!), store(dir, 'history', 'users', name));
      arrives(other, dir, 'build', 'archive');
      expectKept(dir, sent, text);
    },
    180_000,
  );

  it('the text of a co-author’s PDF, and of a day that has a record already, has arrived first', async () => {
    const { dir, run, start } = realPaper();
    await start();
    await run('render');
    await run('pdf', 'archive', 'cleanup');
    const { other, run: ben } = onTheOther(dir);
    const versionsOf = (at: string) =>
      fs.readdirSync(store(at, 'snapshots')).filter((name) => name.startsWith('SRC-'));
    const before = new Set(versionsOf(dir));
    fs.appendFileSync(path.join(other, 'main.tex'), '% A PDF.\n');
    await ben('render');
    fs.appendFileSync(path.join(other, 'main.tex'), '% The day goes on.\n');
    await ben('status'); // Takes the day's version.
    const theirs = versionsOf(other).filter((name) => !before.has(name));
    expect(theirs.length).toBeGreaterThanOrEqual(2);

    for (const name of [...theirs, 'blobs']) arrives(other, dir, 'snapshots', name);
    anHourLater(dir);
    await run('render');
    for (const name of theirs) {
      expect(restoreSnapshotFiles(dir, name, path.join(dir, 'restored')).unreadable).toEqual([]);
    }
  }, 180_000);

  it('two authors on one day: the other’s text has arrived, his record of the day not yet', async () => {
    const { dir, run, write, start } = realPaper();
    await start();
    await run('render');
    await run('pdf', 'archive', 'cleanup');
    const { other, run: ben } = onTheOther(dir);
    fs.appendFileSync(path.join(other, 'main.tex'), '% What Ben wrote.\n');
    await ben('status'); // Takes the day's version.
    const [his] = listDailyTextVersions(other);
    write('Mine, later that day.');
    await run('status');
    for (const name of [his!.snapshotId, 'blobs']) arrives(other, dir, 'snapshots', name);
    anHourLater(dir);
    expect(await run('render')).toMatchObject({ ok: true });

    // His record arrives beside mine, as a sync client puts it.
    const [day] = (
      fs.readdirSync(store(other, 'snapshots', 'daily'), { recursive: true }) as string[]
    )
      .filter((name) => name.endsWith(`${his!.date}.json`))
      .map((name) => path.join('snapshots', 'daily', name));
    fs.cpSync(store(other, day!), store(dir, day!.replace('.json', ' (1).json')));
    const cleaned = await run('pdf', 'archive', 'cleanup');
    expect(cleaned.data).not.toHaveProperty('notChecked');
    const target = path.join(dir, 'restored');
    expect(restoreSnapshotFiles(dir, his!.snapshotId, target).unreadable).toEqual([]);
    expect(fs.readFileSync(path.join(target, 'main.tex'), 'utf8')).toContain('What Ben wrote.');
  }, 180_000);

  it('a co-author’s checkpoint: all of its text has arrived but a small note, and not the history', async () => {
    const { dir, run, start } = realPaper();
    await start();
    await run('render');
    await run('pdf', 'archive', 'cleanup');
    const { other, run: ben } = onTheOther(dir);
    const text = 'What Ben sent out.';
    fs.appendFileSync(path.join(other, 'main.tex'), `% ${text}\n`);
    await ben('render');
    const sent = checkpointOf(await ben('checkpoint', 'add', 'Sent out', '--author', 'Ben'));
    fs.appendFileSync(path.join(other, 'main.tex'), '% He goes on.\n');
    await ben('render');
    fs.cpSync(store(other, 'snapshots'), store(dir, 'snapshots'), {
      recursive: true,
      filter: (file) => path.basename(file) !== 'again.json',
    });
    anHourLater(dir);
    await run('pdf', 'archive', 'cleanup');
    arrives(other, dir, 'history');
    arrives(other, dir, 'build', 'archive');
    expectKept(dir, sent, text);
    const rebuilt = await run('render', '--from-version', 'Sent out');
    expect(rebuilt).toMatchObject({ ok: true });
  }, 180_000);

  it('a day’s record that is an older copy: the evening’s version stays, and it is said', async () => {
    const { dir, run, write, start } = realPaper();
    await start();
    write('In the morning.');
    await run('status');
    const daily = store(dir, 'snapshots', 'daily');
    const morning = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-morning-cli-'));
    tempDirs.push(morning);
    fs.cpSync(daily, morning, { recursive: true });
    write('In the evening.');
    await run('status');
    const [evening] = listDailyTextVersions(dir);
    await run('pdf', 'archive', 'cleanup');

    fs.cpSync(morning, daily, { recursive: true });
    expect(listDailyTextVersions(dir)[0]!.snapshotId).not.toBe(evening!.snapshotId);
    anHourLater(dir);
    const cleaned = await run('pdf', 'archive', 'cleanup');
    const target = path.join(dir, 'restored');
    expect(restoreSnapshotFiles(dir, evening!.snapshotId, target).unreadable).toEqual([]);
    expect(fs.readFileSync(path.join(target, 'main.tex'), 'utf8')).toContain('In the evening.');
    expect(cleaned.data).toMatchObject({ note: expect.stringContaining('1 daily text version') });
  }, 60_000);

  /** Fourteen stand-in PDFs of texts of their own. */
  function fourteenPdfs(dir: string) {
    const main = path.join(dir, 'main.tex');
    const whole = fs.readFileSync(main, 'utf8');
    return Array.from({ length: 14 }, (_, i) => {
      fs.writeFileSync(main, `${whole}% ${i}\n`);
      const snapshot = captureSourceSnapshot(dir, { rootTex: 'main.tex' });
      const pdfPath = path.join(dir, 'made.pdf');
      fs.writeFileSync(pdfPath, `%PDF-1.4\n${i}\n%%EOF\n`);
      const at = new Date().toISOString();
      return publishPdfBuild(
        dir,
        { kind: 'system', name: 'cli-test' },
        {
          rootTex: 'main.tex',
          buildType: 'canonical',
          compiledAt: at,
          publishedAt: at,
          sourceSnapshotId: snapshot.manifest.snapshotId,
          sourceStateHash: snapshot.inventory.sourceStateHash,
          pdfPath,
        },
      );
    });
  }
  const isThere = (dir: string, build: { artifacts: { pdfRelPath?: string } }) =>
    fs.existsSync(path.join(dir, ...build.artifacts.pdfRelPath!.split('/')));

  it('an older copy of the settings, which kept fewer PDFs: a render removes none, until a person says so', async () => {
    const { dir, run, start } = realPaper();
    await start();
    await run('pdf', 'archive', 'configure', '--recent', '2');
    const older = fs.readFileSync(store(dir, 'config.json'));
    await run('pdf', 'archive', 'configure', '--recent', '50');
    const builds = fourteenPdfs(dir);
    fs.writeFileSync(store(dir, 'config.json'), older);

    expect(await run('render')).toMatchObject({ ok: true });
    expect(builds.filter((build) => isThere(dir, build))).toHaveLength(14);
    const cleaned = await run('pdf', 'archive', 'cleanup');
    expect(cleaned.data).toMatchObject({ removedBuildIds: [], notChecked: [{ what: 'rules' }] });
    // Lowered here, by a person: they go.
    await run('pdf', 'archive', 'configure', '--recent', '2');
    const { removedBuildIds } = (await run('pdf', 'archive', 'cleanup')).data as {
      removedBuildIds: string[];
    };
    expect(removedBuildIds).toHaveLength(13);
  }, 120_000);

  it('an older copy of a viewer’s record: the PDF it shows stays', async () => {
    const { dir, run, start } = realPaper();
    await start();
    const [open] = fourteenPdfs(dir);
    const lease = acquireViewerLease(dir, open!.buildId, { ttlMs: 1 });
    const file = store(dir, 'state', 'viewers', `${lease.leaseId}.json`);
    const older = fs.readFileSync(file);
    renewViewerLease(dir, lease.leaseId, { ttlMs: 3_600_000 });
    fs.writeFileSync(file, older);
    await run('pdf', 'archive', 'cleanup');
    expect(isThere(dir, open!)).toBe(true);
  }, 60_000);
});

describe('checkpoints (text versions A2)', () => {
  const MAIN = 'src/article.tex';
  const SUPP = 'src/supplement.tex';
  const twoDocProject = (prefix: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    fs.cpSync(TWO_DOC_PAPER, dir, { recursive: true });
    initProject(dir, { rootTex: MAIN });
    setProjectRoots(dir, [
      { path: MAIN, role: 'main' },
      { path: SUPP, role: 'supplement' },
    ]);
    return dir;
  };
  type Doc = { rootTex: string; snapshotId: string; buildId?: string; pdf: string };
  type Checkpoint = { checkpointId: string; name: string; kind: string; documents: Doc[] };
  const listed = (dir: string) =>
    (runCli(['--project', dir, 'checkpoint', 'list']).json.data as { checkpoints: Checkpoint[] })
      .checkpoints;

  it('checkpoint add keeps every document with its Original PDF; list, rename, keep, delete', () => {
    const dir = twoDocProject('palimtex-checkpoints-cli-');
    const added = runCli([
      '--project',
      dir,
      'checkpoint',
      'add',
      'Sent to co-authors',
      '--note',
      'Round one',
    ]);
    expect(added.status).toBe(0);
    const { checkpoint, pdfs } = added.json.data as {
      checkpoint: Checkpoint & { note: string };
      pdfs: Array<{ rootTex: string; buildId?: string }>;
    };
    expect(plain(checkpoint.checkpointId)).toBe('CKP-001');
    expect(checkpoint).toMatchObject({
      name: 'Sent to co-authors',
      note: 'Round one',
      kind: 'manual',
    });
    // Built at once (an explicit command), each from the checkpoint's own version.
    expect(checkpoint.documents.map((doc) => [doc.rootTex, doc.pdf])).toEqual([
      [MAIN, 'ready'],
      [SUPP, 'ready'],
    ]);
    expect(pdfs.map((item) => [item.rootTex, Boolean(item.buildId)])).toEqual([
      [MAIN, true],
      [SUPP, true],
    ]);
    const suppDoc = checkpoint.documents[1]!;
    const info = runCli(['--project', dir, 'pdf', 'info', suppDoc.buildId!]);
    expect(info.json.data).toMatchObject({
      build: { buildType: 'canonical', rebuiltFrom: { snapshotId: suppDoc.snapshotId } },
      protectionReasons: expect.arrayContaining([
        { kind: 'checkpoint', relationshipId: checkpoint.checkpointId },
      ]),
    });

    const versions = runCli(['--project', dir, 'versions', 'list', '--root', SUPP]);
    expect(
      (versions.json.data as { documents: Array<{ checkpoints: unknown[] }> }).documents[0]!
        .checkpoints,
    ).toEqual([
      expect.objectContaining({
        checkpointId: checkpoint.checkpointId,
        pdf: 'ready',
        buildId: suppDoc.buildId,
      }),
    ]);
    // A checkpoint is a stored version: render --from-version takes its name or ID.
    const rebuilt = runCli([
      '--project',
      dir,
      'render',
      '--from-version',
      'Sent to co-authors',
      '--root',
      SUPP,
    ]);
    expect(rebuilt.json.data).toMatchObject({
      ok: true,
      version: { snapshotId: suppDoc.snapshotId },
    });

    // Agents may add one, but renaming, keeping and deleting are for people.
    const byAgent = runCli([
      '--project',
      dir,
      'checkpoint',
      'add',
      'Before the agent edits',
      '--actor-kind',
      'agent',
      '--author',
      'helper-agent',
    ]);
    expect(byAgent.status).toBe(0);
    const theirs = (byAgent.json.data as { checkpoint: Checkpoint }).checkpoint.checkpointId;
    for (const args of [
      ['delete', theirs],
      ['rename', theirs, 'Renamed'],
      ['keep', theirs],
    ]) {
      const refused = runCli(['--project', dir, 'checkpoint', ...args, '--actor-kind', 'agent']);
      expect(refused.status).toBe(2);
      expect(refused.json).toMatchObject({ ok: false, error: { code: 'CHECKPOINT_HUMAN_ONLY' } });
    }
    expect(
      runCli(['--project', dir, 'checkpoint', 'add', 'Sent to co-authors']).json,
    ).toMatchObject({ ok: false, error: { code: 'CHECKPOINT_NAME_TAKEN' } });
    expect(
      runCli(['--project', dir, 'checkpoint', 'rename', theirs, 'Checked by me']).json.data,
    ).toMatchObject({ name: 'Checked by me' });
    expect(runCli(['--project', dir, 'checkpoint', 'keep', 'Checked by me']).status).toBe(0);
    expect(runCli(['--project', dir, 'checkpoint', 'delete', 'Checked by me']).status).toBe(0);
    expect(listed(dir).map((item) => item.checkpointId)).toEqual([checkpoint.checkpointId]);
  }, 300_000);

  it('checkpoint add --from-build keeps that build and pins it; only Original builds', () => {
    const dir = twoDocProject('palimtex-checkpoints-from-build-');
    const original = runCli(['--project', dir, 'render', '--mode', 'canonical', '--root', SUPP]);
    const buildId = (original.json.data as { buildId: string }).buildId;
    fs.appendFileSync(path.join(dir, SUPP), '\n% edited after the build\n');
    const saved = runCli([
      '--project',
      dir,
      'checkpoint',
      'add',
      'As built',
      '--from-build',
      buildId,
    ]);
    expect(saved.status).toBe(0);
    expect(saved.json.data).toMatchObject({
      checkpoint: {
        fromBuildId: buildId,
        documents: [{ rootTex: SUPP, buildId, pdf: 'ready' }],
      },
      pdfs: [],
    });
    expect(runCli(['--project', dir, 'pdf', 'info', buildId]).json.data).toMatchObject({
      build: { pinned: true },
    });
    const proposed = runCli(['--project', dir, 'render', '--mode', 'proposed', '--root', SUPP]);
    const refused = runCli([
      '--project',
      dir,
      'checkpoint',
      'add',
      'Proposed one',
      '--from-build',
      (proposed.json.data as { buildId: string }).buildId,
    ]);
    expect(refused.json).toMatchObject({
      ok: false,
      error: { code: 'CHECKPOINT_BUILD_NOT_ORIGINAL' },
    });
  }, 300_000);

  it('the first command after days away saves the text as left, says so, and builds no PDF', () => {
    const dir = twoDocProject('palimtex-checkpoints-away-');
    const away = new Date();
    away.setDate(away.getDate() - 10);
    recordDailyTextVersions(dir, { now: away });
    const [left] = listDailyTextVersions(dir, SUPP);
    // Edited in another editor while PalimTeX was not looking.
    fs.appendFileSync(path.join(dir, SUPP), '\n% edited elsewhere\n');

    const first = spawnSync(process.execPath, [CLI_BIN, '--project', dir, 'status'], {
      encoding: 'utf8',
    });
    expect(first.status).toBe(0);
    expect(first.stderr).toContain(
      `PalimTeX saved your text as you left it on ${left!.date} as the checkpoint “Automatic: as left on ${left!.date} (back after 10 days)”. The text has changed since then (edited outside PalimTeX).`,
    );
    const status = JSON.parse(first.stdout) as {
      data: { dailyTextVersions: Array<{ rootTex: string; outcome: string }> };
    };
    // Taken before today's version (which holds the edit).
    expect(status.data.dailyTextVersions.find((v) => v.rootTex === SUPP)!.outcome).toBe('created');
    const [automatic] = listed(dir);
    expect(automatic).toMatchObject({ kind: 'automatic' });
    expect(plain(automatic!.checkpointId)).toBe('CKP-001');
    expect(automatic!.documents.find((doc) => doc.rootTex === SUPP)).toMatchObject({
      snapshotId: left!.snapshotId,
      pdf: 'pending',
    });
    // An ordinary command never waits for a compile.
    expect(runCli(['--project', dir, 'pdf', 'history']).json.data).toEqual({ builds: [] });

    // Once per absence: the next command says nothing.
    const second = spawnSync(process.execPath, [CLI_BIN, '--project', dir, 'checkpoint', 'list'], {
      encoding: 'utf8',
    });
    expect(second.stderr).not.toContain('PalimTeX saved your text');
    expect(listed(dir)).toHaveLength(1);

    // The next render fills the pending PDFs, each from the version as left.
    const rendered = runCli(['--project', dir, 'render', '--mode', 'canonical', '--root', SUPP]);
    expect(rendered.status).toBe(0);
    expect(
      (
        rendered.json.data as { checkpointPdfs: Array<{ rootTex: string; buildId?: string }> }
      ).checkpointPdfs.map((item) => [item.rootTex, Boolean(item.buildId)]),
    ).toEqual([
      [MAIN, true],
      [SUPP, true],
    ]);
    expect(listed(dir)[0]!.documents.map((doc) => doc.pdf)).toEqual(['ready', 'ready']);
  }, 300_000);

  it('checkpoint configure sets the automatic checkpoint; 0 days turns it off', () => {
    const dir = twoDocProject('palimtex-checkpoints-configure-');
    const configured = runCli([
      '--project',
      dir,
      'checkpoint',
      'configure',
      '--automatic-after-days',
      '0',
      '--automatic-keep',
      '5',
    ]);
    expect(configured.json.data).toEqual({ automaticAfterDays: 0, automaticKept: 5 });
    const away = new Date();
    away.setDate(away.getDate() - 30);
    recordDailyTextVersions(dir, { now: away });
    const status = spawnSync(process.execPath, [CLI_BIN, '--project', dir, 'status'], {
      encoding: 'utf8',
    });
    expect(status.stderr).not.toContain('PalimTeX saved your text');
    expect(listed(dir)).toEqual([]);
    expect(
      runCli(['--project', dir, 'checkpoint', 'configure', '--automatic-keep', '0']).status,
    ).toBe(2);
  });
});

describe('Redline against an earlier version (B)', () => {
  it('render --against takes a folder, a build or git:<ref> for one document at a time', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-redline-against-cli-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-sent-cli-'));
    tempDirs.push(dir, outside);
    fs.cpSync(TWO_DOC_PAPER, dir, { recursive: true });
    initProject(dir, { rootTex: 'src/article.tex' });
    const roots = ['--main', 'src/article.tex', '--supplement', 'src/supplement.tex'];
    expect(runCli(['--project', dir, 'roots', 'set', ...roots]).status).toBe(0);
    const original = runCli([
      '--project',
      dir,
      'render',
      '--mode',
      'canonical',
      '--root',
      'src/article.tex',
    ]);
    expect(original.status).toBe(0);
    const originalBuild = (original.json.data as { buildId: string }).buildId;
    // The copy as submitted, next to where the CLI runs; the text has changed since.
    fs.cpSync(path.join(dir, 'src'), path.join(outside, 'sent-v1'), { recursive: true });
    const supplement = path.join(dir, 'src', 'supplement.tex');
    fs.writeFileSync(
      supplement,
      fs.readFileSync(supplement, 'utf8').replace('Error rate by shift.', 'Error rate by line.'),
    );
    const intro = path.join(dir, 'src', 'sections', 'introduction.tex');
    fs.writeFileSync(intro, fs.readFileSync(intro, 'utf8').replace('balance work', 'spread work'));

    const against = [
      '--project',
      dir,
      'render',
      '--mode',
      'redline',
      '--against',
      'sent-v1',
      '--root',
      'src/supplement.tex',
    ];
    const fromFolder = runCli(against, outside);
    expect(fromFolder.status).toBe(0);
    expect(fromFolder.json.data).toMatchObject({
      ok: true,
      isRedline: true,
      rootTex: 'supplement.tex',
      // (The CLI's working folder is the real path of the temporary folder.)
      against: {
        kind: 'path',
        label: 'sent-v1',
        path: path.join(fs.realpathSync(outside), 'sent-v1'),
      },
    });
    const rendered = path.join(dir, 'rendered_pdfs');
    expect(fs.existsSync(path.join(rendered, 'supplement_redline_vs_sent-v1.pdf'))).toBe(true);
    const info = runCli([
      '--project',
      dir,
      'pdf',
      'info',
      (fromFolder.json.data as { buildId: string }).buildId,
    ]);
    expect(info.json.data).toMatchObject({
      build: { buildType: 'redline', against: { kind: 'path', label: 'sent-v1' } },
    });

    // A build ID, without --mode: a Redline all the same, of the main text only.
    const fromBuild = runCli([
      '--project',
      dir,
      'render',
      '--against',
      originalBuild,
      '--root',
      'src/article.tex',
    ]);
    expect(fromBuild.status).toBe(0);
    expect(fromBuild.json.data).toMatchObject({
      mode: 'redline',
      rootTex: 'article.tex',
      against: { kind: 'build', buildId: originalBuild, label: originalBuild },
    });
    expect(fs.existsSync(path.join(rendered, `article_redline_vs_${originalBuild}.pdf`))).toBe(
      true,
    );

    // Refused: another mode, no record, with --from-version, nothing to compare, no git here.
    for (const [extra, code] of [
      [['--against', originalBuild, '--mode', 'canonical'], 'INVALID_MODE'],
      [['--against', originalBuild, '--no-archive'], 'INVALID_OPTIONS'],
      [['--against', originalBuild, '--from-version', '2026-11-20'], 'INVALID_OPTIONS'],
      [['--against', 'nothing-here'], 'VERSION_INVALID'],
      [['--against', 'git:v1'], 'VERSION_NOT_FOUND'],
    ] as const) {
      const refused = runCli(['--project', dir, 'render', '--root', 'src/article.tex', ...extra]);
      expect(refused.status).toBe(2);
      expect(refused.json).toMatchObject({ ok: false, error: { code } });
    }
  }, 240_000);
});

/** The CLI run without blocking the test worker (an export compiles twice). */
function runCliAsync(
  args: string[],
  cwd?: string,
  env: NodeJS.ProcessEnv = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_BIN, ...args], {
      cwd: cwd ?? REPO_ROOT,
      env: { ...process.env, ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code) => {
      if (!stdout.trim()) {
        reject(new Error(`CLI produced empty stdout (exit=${code}): ${stderr}`));
        return;
      }
      resolve({ status: code ?? 1, json: JSON.parse(stdout) as Record<string, unknown> });
    });
  });
}

describe('palimtex export (Export Submission Copy)', () => {
  it('writes the copy into submission/<profile>-<date>, then checks it again with --check', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-export-cli-'));
    tempDirs.push(dir);
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    expect(runCli(['--project', dir, 'init']).status).toBe(0);

    const exported = await runCliAsync(['--project', dir, 'export', '--profile', 'default']);
    expect(exported.status).toBe(0);
    const data = exported.json.data as {
      folder: string;
      files: string[];
      figures: Array<{ file: string; source: string; status: string }>;
      proof: { status: string; pages: { original: number; copy: number } };
      bibliography: { done: string };
    };
    const today = new Date();
    const day = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    expect(data.folder).toBe(path.join(dir, 'submission', `default-${day}`));
    expect(data.files).toEqual(['Figure1.png', 'Figure2.png', 'main.tex']);
    expect(data.figures.map((f) => [f.file, f.source])).toEqual([
      ['Figure1.png', 'figures/architecture.png'],
      ['Figure2.png', 'figures/results.png'],
    ]);
    expect(data.bibliography.done).toBe('bbl');
    expect(data.proof).toMatchObject({ status: 'same', pages: { original: 2, copy: 2 } });

    // --check runs the same checks on the copy as it is now (after an agent fixed figures in it).
    const checked = await runCliAsync(
      ['export', '--profile', 'default', '--check', path.relative(dir, data.folder)],
      dir,
    );
    expect(checked.status).toBe(0);
    expect(checked.json.data).toMatchObject({
      // Found from the command's working folder, where the temp folder's links are resolved.
      folder: fs.realpathSync(data.folder),
      mainFile: 'main.tex',
      figures: [{ file: 'Figure1.png' }, { file: 'Figure2.png' }],
      proof: { status: 'same' },
    });
    expect(fs.readdirSync(path.join(dir, 'submission'))).toEqual([`default-${day}`]);
  });

  it('refuses an unknown profile, a check with a Redline, and a copy that is not there', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-export-cli-'));
    tempDirs.push(dir);
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    expect(runCli(['--project', dir, 'init']).status).toBe(0);
    for (const [args, code] of [
      [['--profile', 'conference'], 'PROFILE_NOT_FOUND'],
      [
        ['--profile', 'default', '--check', 'submission/x', '--redline-against', '2026-11-20'],
        'INVALID_OPTIONS',
      ],
      [
        ['--profile', 'default', '--check', 'submission/x', '--out', 'elsewhere'],
        'INVALID_OPTIONS',
      ],
      [['--profile', 'default', '--check', 'submission/nowhere'], 'COPY_NOT_FOUND'],
      [['--profile', 'default', '--out', path.join(dir, 'copies')], 'OUT_IN_PROJECT'],
    ] as const) {
      const refused = await runCliAsync(['--project', dir, 'export', ...args]);
      expect(refused.status).toBe(2);
      expect(refused.json).toMatchObject({ ok: false, error: { code } });
    }
    const unknown = await runCliAsync(['--project', dir, 'export', '--profile', 'conference']);
    expect((unknown.json.error as { message: string }).message).toMatch(/Profiles: default/);
    expect(fs.existsSync(path.join(dir, 'submission'))).toBe(false);
  });
});

describe('placing what an agent anchors or proposes (D13)', () => {
  const introRel = 'sections/introduction.tex';
  function paper(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-place-'));
    tempDirs.push(dir);
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    expect(runCli(['--project', dir, 'init']).status).toBe(0);
    return dir;
  }
  function proposalFile(dir: string, body: unknown): string {
    const file = path.join(path.dirname(dir), `${path.basename(dir)}-proposal.json`);
    fs.writeFileSync(file, JSON.stringify(body));
    tempDirs.push(file);
    return file;
  }
  const errorOf = (res: { json: Record<string, unknown> }) =>
    res.json.error as { code: string; message: string };

  it('a comment quote found twice names the lines it is on', () => {
    const dir = paper();
    const res = runCli([
      '--project',
      dir,
      'comments',
      'add',
      '--file',
      introRel,
      '--quote',
      '\\method{}',
      '--body',
      'Define the name once.',
    ]);
    expect(res.status).toBe(2);
    expect(errorOf(res)).toMatchObject({ code: 'AMBIGUOUS_TARGET' });
    expect(errorOf(res).message).toContain('lines 4, 13');
  });

  it('offsets whose text is not the original say what is there; --compile without --dry-run is refused', () => {
    const dir = paper();
    const text = fs.readFileSync(path.join(dir, introRel), 'utf8');
    const at = text.indexOf('reconciling');
    const wrong = runCli([
      '--project',
      dir,
      'revisions',
      'propose',
      '--file',
      proposalFile(dir, {
        revisions: [
          {
            explanation: 'x',
            sourceOps: [
              {
                relPath: introRel,
                from: at,
                to: at + 11,
                expectedOriginal: 'unifying',
                replacement: 'joining',
              },
            ],
          },
        ],
      }),
    ]);
    expect(errorOf(wrong).code).toBe('INVALID_SOURCE_OP');
    expect(errorOf(wrong).message).toContain('"reconciling"');
    expect(errorOf(wrong).message).toContain('line 4');
    const file = proposalFile(dir, {
      revisions: [
        {
          explanation: 'x',
          sourceOps: [
            { relPath: introRel, expectedOriginal: 'reconciling', replacement: 'joining' },
          ],
        },
      ],
    });
    const compileOnly = runCli([
      '--project',
      dir,
      'revisions',
      'propose',
      '--file',
      file,
      '--compile',
    ]);
    expect(errorOf(compileOnly).code).toBe('INVALID_OPTIONS');
    expect(
      (runCli(['--project', dir, 'revisions', 'list', '--all']).json.data as { revisions: [] })
        .revisions,
    ).toEqual([]);
  });
});

describe('the name a person writes under', () => {
  it('is refused when another computer has it in this paper, with a free one; nothing is written', () => {
    const dir = tempFolder('palimtex-name-cli-');
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    const here = process.env[MACHINE_DIR_ENV];
    try {
      process.env[MACHINE_DIR_ENV] = tempFolder('palimtex-their-data-');
      setDisplayName('Ann');
      expect(runCli(['--project', dir, 'init']).status).toBe(0);
      const add = ['comments', 'add', '--file', 'main.tex', '--line', '1', '--body', 'Hm.'];
      const first = runCli(['--project', dir, ...add, '--author', 'Ann']);
      expect(first.json.data).toMatchObject({ author: { kind: 'human', name: 'Ann' } });
      // Which computer it is of is for the program alone.
      expect(
        JSON.stringify(runCli(['--project', dir, 'comments', 'list', '--all']).json),
      ).not.toContain('fromComputer');
      const [file] = historyFilesOf(dir);
      const before = fs.readFileSync(path.join(dir, 'palimtex', 'history', 'users', file!), 'utf8');

      process.env[MACHINE_DIR_ENV] = here;
      const refused = runCli(['--project', dir, ...add, '--author', 'ann']);
      expect(refused.status).toBe(2);
      expect(refused.json.error).toEqual({
        code: 'NAME_TAKEN',
        message:
          '“ann” is already used in this paper from another computer. Nothing was written. Choose another name, such as “ann 2”. Set it for this paper: palimtex name "ann 2" --only-here',
        exitCode: 2,
      });
      expect(historyFilesOf(dir)).toEqual([file]);
      expect(fs.readFileSync(path.join(dir, 'palimtex', 'history', 'users', file!), 'utf8')).toBe(
        before,
      );
      expect(runCli(['--project', dir, ...add, '--author', 'ann 2']).status).toBe(0);
    } finally {
      process.env[MACHINE_DIR_ENV] = here;
    }
  });

  it('`palimtex name` says it and changes it; status says a taken one, and what has not arrived', () => {
    const dir = tempFolder('palimtex-name-cli-');
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    const here = process.env[MACHINE_DIR_ENV];
    const run = (...args: string[]) => runCli(['--project', dir, ...args]).json.data;
    const [mine, theirs] = [tempFolder('palimtex-my-data-'), tempFolder('palimtex-their-data-')];
    const on = (computer: string) => (process.env[MACHINE_DIR_ENV] = computer);
    const add = (body: string) =>
      run('comments', 'add', '--file', 'main.tex', '--line', '1', '--body', body) as {
        commentId: string;
        shown: string;
        author: { name: string };
      };
    try {
      on(mine);
      run('init');
      // Outside every paper too: the name is the computer's.
      expect(run('name', 'Ann')).toEqual({ name: 'Ann', everyPaper: 'Ann' });
      expect(add('Mine.')).toMatchObject({ shown: 'Ann · 1', author: { name: 'Ann' } });
      const [file] = historyFilesOf(dir) as [string];
      on(theirs);
      setDisplayName('Ann');
      const taken = {
        ...{ name: 'Ann', isTaken: true, free: 'Ann 2' },
        say: expect.stringMatching(
          /^“Ann” is already used in this paper from another computer, last on /,
        ),
      };
      expect(run('status')).toMatchObject({ nameProblem: taken });
      expect(run('name', 'Ann 2', '--only-here')).toEqual({ name: 'Ann 2', everyPaper: 'Ann' });
      const { commentId } = add('Theirs.');
      expect(run('comments', 'list', '--all')).toMatchObject({
        comments: [
          { shown: 'Ann · 1', body: 'Mine.' },
          { commentId, shown: 'Ann 2 · 1', body: 'Theirs.' },
        ],
      });
      const status = run('status');
      expect(status).not.toHaveProperty('nameProblem');
      expect(status).not.toHaveProperty('history');
      // The other computer's file has not been synced yet.
      const place = path.join(dir, 'palimtex', 'history', 'users', file);
      fs.renameSync(place, path.join(theirs, file));
      expect(run('status')).toMatchObject({
        history: { missing: [{ file: `users/${file}`, entries: expect.any(Number) as number }] },
      });
      fs.renameSync(path.join(theirs, file), place);
      expect(run('name', 'Berg')).toEqual({ name: 'Berg', everyPaper: 'Berg' });
      expect(run('comments', 'get', commentId)).toMatchObject({ author: { name: 'Berg' } });
    } finally {
      process.env[MACHINE_DIR_ENV] = here;
    }
  });

  it('what a card shows stands for its number: said which was taken, and refused where it is not one thing', () => {
    const dir = tempFolder('palimtex-called-cli-');
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    const here = process.env[MACHINE_DIR_ENV];
    const run = (...args: string[]) => runCli(['--project', dir, ...args]).json;
    const add = (body: string) =>
      (
        run('comments', 'add', '--file', 'main.tex', '--line', '1', '--body', body).data as {
          commentId: string;
        }
      ).commentId;
    const statusOf = (id: string) => (run('comments', 'get', id).data as { status: string }).status;
    try {
      process.env[MACHINE_DIR_ENV] = tempFolder('palimtex-my-data-');
      run('init');
      setDisplayName('Ann');
      const [one, two] = [add('Which boats?'), add('And the nets?')];
      expect(run('comments', 'get', 'Ann · 1').data).toMatchObject({
        commentId: one,
        shown: 'Ann · 1',
        numberNotes: [`“Ann · 1” was taken for ${one}, the comment “Which boats?”.`],
      });
      expect(run('comments', 'resolve', 'ann 2').data).toMatchObject({ commentId: two });
      expect([statusOf(one), statusOf(two)]).toEqual(['open', 'resolved']);
      expect(run('history', 'search', 'Ann 2').data).toMatchObject({ hits: [{ id: two }] });

      expect(run('comments', 'resolve', 'Ann · 9').error).toMatchObject({
        code: 'NUMBER_NOT_FOUND',
        message:
          'Nothing in this paper is called “Ann · 9”. Commands take the whole number, such as C-k7qm-012: click the name on its card to copy it.',
      });

      // Another Ann, from before they saw each other's.
      const [file] = historyFilesOf(dir) as [string];
      const place = path.join(dir, 'palimtex', 'history', 'users', file);
      fs.renameSync(place, path.join(dir, file));
      process.env[MACHINE_DIR_ENV] = tempFolder('palimtex-their-data-');
      setDisplayName('Ann');
      const theirs = add('Whose boats?');
      fs.renameSync(path.join(dir, file), place);
      const { code, message } = run('comments', 'resolve', 'Ann · 1').error as Record<
        string,
        string
      >;
      expect(code).toBe('AMBIGUOUS_NUMBER');
      for (const each of [
        `the comment “Which boats?” (write ${one})`,
        `the comment “Whose boats?” (write ${theirs})`,
        'Nothing was done',
      ]) {
        expect(message).toContain(each);
      }
      expect([statusOf(one), statusOf(theirs)]).toEqual(['open', 'open']);
      // With what the card says after it, it is one of them.
      const { shown } = run('comments', 'get', theirs).data as { shown: string };
      expect(run('comments', 'get', shown).data).toMatchObject({ commentId: theirs });
    } finally {
      process.env[MACHINE_DIR_ENV] = here;
    }
  });

  it('a number 0.1 gave to two things: read as one of them, saying so; nothing is written to it', () => {
    const dir = tempFolder('palimtex-twice-cli-');
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    runCli(['--project', dir, 'init']);
    const made = (body: string, minute: number) => {
      const at = `2026-06-01T10:0${minute}:00.000Z`;
      const comment = {
        ...{ commentId: 'C001', body, author: { kind: 'human', name: 'Ann' }, status: 'open' },
        ...{ replies: [], linkedRevisionIds: [], conflictsWithCommentIds: [] },
        anchor: { anchorId: 'ANC-0001', kind: 'pdf_only', historical: {}, current: {} },
        ...{ createdAt: at, updatedAt: at },
      };
      return { type: 'comment.created', at, payload: { comment } };
    };
    // Two git branches, joined with the lines of both.
    const ann = { kind: 'human' as const, name: 'Ann' };
    const events = path.join(dir, 'palimtex', 'history', 'events.jsonl');
    writeAs01(dir, ann, () => [made('On one', 1)], 'single');
    const one = fs.readFileSync(events, 'utf8');
    fs.rmSync(events);
    writeAs01(dir, ann, () => [made('On two', 2)], 'single');
    fs.appendFileSync(events, one);

    const read = runCli(['--project', dir, 'comments', 'get', 'C001']).json;
    expect(read.data).toMatchObject({
      body: 'On one',
      numberNotes: [
        expect.stringMatching(
          /^C001 was taken for the comment “On one” \(write \.:C001\)\. It can also mean the comment “On two” \(write C-[0-9a-f]{4}-001\)\.$/,
        ),
      ],
    });
    const reply = ['comments', 'reply', 'C001', '--body', 'Yes.'];
    const refused = runCli(['--project', dir, ...reply]).json.error;
    expect(refused).toMatchObject({
      code: 'AMBIGUOUS_NUMBER',
      message: expect.stringContaining(
        'C001 can mean two things as an earlier version of PalimTeX gave it to more than one: ',
      ),
    });
    const [other] = /C-[0-9a-f]{4}-001/.exec((refused as { message: string }).message)!;
    reply[2] = other;
    expect(runCli(['--project', dir, ...reply]).json.data).toMatchObject({ body: 'On two' });
  });
});

describe('another format of the paper, for an agent in a terminal (0.2 plan)', () => {
  it('a staged switch of template and citations is told as the person’s one card tells it', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-format-'));
    tempDirs.push(dir);
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    const run = <T>(...args: string[]) => {
      const { status, json } = runCli(['--project', dir, ...args]);
      expect(status).toBe(0);
      return json.data as T;
    };
    run('init');
    const { session, stagingDir } = run<{ session: { sessionId: string }; stagingDir: string }>(
      ...['session', 'start', '--name', 'Harbour journal', '--agent', 'claude'],
    );
    const edit = (relPath: string, change: (text: string) => string) => {
      const file = path.join(stagingDir, relPath);
      fs.writeFileSync(file, change(fs.readFileSync(file, 'utf8')));
    };
    edit('main.tex', (text) =>
      text
        .replace('\\documentclass[twocolumn]{article}', '\\documentclass{harbour}')
        .replace('lineno,cite}', 'lineno}\n\\usepackage{natbib}')
        .replace('\\bibliographystyle{plain}', '\\bibliographystyle{plainnat}'),
    );
    fs.writeFileSync(path.join(stagingDir, 'harbour.cls'), '\\LoadClass{article}\n');
    for (const name of ['introduction', 'related', 'methods', 'discussion']) {
      edit(`sections/${name}.tex`, (text) => text.replaceAll('\\cite{', '\\citep{'));
    }
    edit('sections/results.tex', (text) => `${text}\nOne more sentence.\n`);
    const { revisions } = run<{ revisions: { revisionId: string }[] }>(
      ...['session', 'capture', session.sessionId, '--agent', 'claude'],
      ...['--instruction', 'The harbour journal asks for its own class.'],
    );

    const list = run<{
      formatChanges: { revisionIds: string[] }[];
      revisions: { revisionId: string; groupId?: string; sourceOps: { relPath: string }[] }[];
    }>('revisions', 'list');
    expect(list.formatChanges).toEqual([
      {
        revisionIds: expect.any(Array) as string[],
        what: [
          'Template: article to harbour',
          'Style file added: harbour.cls',
          'Citation style: numbered to author and year',
          'Bibliography style: plain to plainnat',
          'Package added: natbib',
          'Package taken out: cite',
          '7 citations rewritten to match',
        ],
        explanation: 'The harbour journal asks for its own class.',
        pages: [{ document: 'main.tex' }],
      },
    ]);
    const [format] = list.formatChanges;
    expect(format!.revisionIds).toHaveLength(revisions.length - 1);
    const words = list.revisions.filter((r) => !format!.revisionIds.includes(r.revisionId));
    expect(words.map((r) => r.sourceOps.map((op) => op.relPath))).toEqual([
      ['sections/results.tex'],
    ]);
    // Accepted by any of its parts, all of it and nothing else.
    const last = format!.revisionIds.at(-1)!;
    run('revisions', 'accept', last, '--human-confirm');
    expect(run<object>('revisions', 'list')).not.toHaveProperty('formatChanges');
    expect(fs.readFileSync(path.join(dir, 'main.tex'), 'utf8')).toContain('{harbour}');
    expect(fs.readFileSync(path.join(dir, 'sections/results.tex'), 'utf8')).not.toContain(
      'One more sentence.',
    );
  });

  it('palimtex history convert --dry-run previews without mutating disk, and convert migrates 0.1 history once', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-cli-convert01-'));
    tempDirs.push(dir);
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    initProject(dir, { rootTex: 'main.tex' });

    const ann = { kind: 'human' as const, name: 'Ann' };
    const at = '2026-06-01T10:00:00.000Z';
    const eventsPath = path.join(dir, 'palimtex', 'history', 'events.jsonl');
    const makeComment = (body: string) => ({
      type: 'comment.created' as const,
      at,
      payload: {
        comment: {
          commentId: 'C001',
          body,
          author: ann,
          status: 'open',
          replies: [],
          linkedRevisionIds: [],
          conflictsWithCommentIds: [],
          anchor: { anchorId: 'ANC-0001', kind: 'pdf_only', historical: {}, current: {} },
          createdAt: at,
          updatedAt: at,
        },
      },
    });
    writeAs01(dir, ann, () => [makeComment('Legacy branch one')], 'single');
    const firstRaw = fs.readFileSync(eventsPath, 'utf8');
    fs.rmSync(eventsPath);
    writeAs01(dir, ann, () => [makeComment('Legacy branch two')], 'single');
    fs.appendFileSync(eventsPath, firstRaw);
    const rawBefore = fs.readFileSync(eventsPath);

    const dry = runCli(['--project', dir, 'history', 'convert', '--dry-run']);
    expect(dry.status).toBe(0);
    expect(dry.json.ok).toBe(true);
    expect(dry.json.data).toMatchObject({
      converted: true,
      dryRun: true,
      legacyFiles: ['events.jsonl'],
      eventCount: 2,
      chainValid: true,
    });
    // Disk untouched by --dry-run
    expect(fs.readFileSync(eventsPath)).toEqual(rawBefore);
    expect(fs.existsSync(path.join(dir, 'palimtex', 'state', 'history-0.1-backup'))).toBe(false);

    const live = runCli(['--project', dir, 'history', 'convert']);
    expect(live.status).toBe(0);
    expect(live.json.ok).toBe(true);
    const data = live.json.data as {
      converted: boolean;
      dryRun: boolean;
      convertedFile: string;
      backupDir: string;
      eventCount: number;
      chainValid: boolean;
    };
    expect(data).toMatchObject({
      converted: true,
      dryRun: false,
      eventCount: 2,
      chainValid: true,
    });
    expect(data.convertedFile).toMatch(/^palimtex\/history\/users\/legacy-[0-9a-f]{8}\.jsonl$/);
    expect(fs.existsSync(eventsPath)).toBe(false);
    expect(fs.readFileSync(path.join(dir, ...data.backupDir.split('/'), 'events.jsonl'))).toEqual(
      rawBefore,
    );

    // Second run is a clean idempotent no-op
    const again = runCli(['--project', dir, 'history', 'convert']);
    expect(again.status).toBe(0);
    expect(again.json.data).toMatchObject({
      converted: false,
      dryRun: false,
      legacyFiles: [],
      eventCount: 0,
      chainValid: true,
    });
  });
});
