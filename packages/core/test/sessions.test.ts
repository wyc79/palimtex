import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SessionError,
  acceptRevisions,
  captureSession,
  createComment,
  defaultStagingLocation,
  discardSession,
  getSessionStatus,
  initProject,
  readCurrentState,
  rejectRevision,
  setProjectRoots,
  sha256,
  startSession,
  transact,
} from '@palimtex/core';
import { plain } from './support/numbers.js';

const BASIC_PAPER = fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url));
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

const tempDirs: string[] = [];

function copyBasicPaper(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-ses-'));
  tempDirs.push(dir);
  fs.cpSync(BASIC_PAPER, dir, { recursive: true });
  // Simulate an existing .git folder that must never be copied into staging.
  fs.mkdirSync(path.join(dir, '.git'));
  fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  initProject(dir);
  return dir;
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

describe('isolated agent editing staging sessions (T1.7)', () => {
  it('captures multi-file text + bib + new binary figure while keeping canonical SHA-256 unchanged', () => {
    const dir = copyBasicPaper();
    const human = { kind: 'human' as const, name: 'alice' };
    const agent = { kind: 'agent' as const, name: 'claude' };

    const canonicalHashesBefore = snapshotCanonicalHashes(dir);

    const started = startSession(dir, agent, {
      name: 'polish-intro',
      instruction: 'Tighten intro, add ablation figure, and add citation in references.bib',
    });
    expect(plain(started.session.sessionId)).toBe('SES-001');
    expect(fs.existsSync(path.join(started.stagingDir, 'palimtex'))).toBe(false);
    expect(fs.existsSync(path.join(started.stagingDir, '.git'))).toBe(false);
    expect(fs.existsSync(path.join(started.stagingDir, 'sections', 'introduction.tex'))).toBe(true);

    // Agent edits intro, references.bib, adds figures/ablation.png, and leaves LaTeX build junk
    const stagedIntroPath = path.join(started.stagingDir, 'sections', 'introduction.tex');
    const stagedIntro = fs.readFileSync(stagedIntroPath, 'utf8');
    fs.writeFileSync(
      stagedIntroPath,
      stagedIntro.replace('reconciling direct prose authoring', 'unifying visual prose authoring') +
        '\n\\begin{figure}[t]\n\\includegraphics[width=\\linewidth]{ablation}\n\\caption{Ablation.}\n\\end{figure}\n',
    );

    const stagedBibPath = path.join(started.stagingDir, 'references.bib');
    fs.appendFileSync(
      stagedBibPath,
      '\n@misc{palim2026,\n  title={PalimTeX Review},\n  year={2026}\n}\n',
    );

    fs.writeFileSync(path.join(started.stagingDir, 'figures', 'ablation.png'), PNG_BYTES);
    // Build artifacts that MUST be ignored during capture
    fs.writeFileSync(path.join(started.stagingDir, 'main.aux'), 'aux junk\n');
    fs.writeFileSync(path.join(started.stagingDir, 'main.log'), 'log junk\n');
    fs.writeFileSync(path.join(started.stagingDir, 'main.pdf'), '%PDF-1.5\n');

    const status = getSessionStatus(dir, started.session.sessionId);
    expect(status.modifiedText).toEqual(['references.bib', 'sections/introduction.tex']);
    expect(status.addedBinary).toEqual(['figures/ablation.png']);
    expect(status.addedText).toEqual([]);

    const captured = captureSession(dir, agent, started.session.sessionId, {
      batchName: 'BATCH-GP-202',
    });
    expect(captured.batch.origin).toBe('agent_staging_workspace');
    expect(captured.batch.name).toBe('BATCH-GP-202');
    expect(captured.revisions).toHaveLength(2);
    for (const rev of captured.revisions) {
      expect(rev.commentIds).toEqual([]);
    }

    const introRev = captured.revisions.find((r) =>
      r.sourceOps.some((op) => op.relPath === 'sections/introduction.tex'),
    )!;
    expect(introRev.assetOps).toHaveLength(1);
    expect(introRev.assetOps[0]?.targetRelPath).toBe('figures/ablation.png');

    // Canonical files MUST remain 100% SHA-256 identical prior to human accept
    expect(snapshotCanonicalHashes(dir)).toEqual(canonicalHashesBefore);

    // Rejecting bib revision leaves canonical references.bib unchanged
    const bibRev = captured.revisions.find((r) =>
      r.sourceOps.some((op) => op.relPath === 'references.bib'),
    )!;
    rejectRevision(dir, human, bibRev.revisionId, 'Do not cite unpublished draft');
    expect(sha256(fs.readFileSync(path.join(dir, 'references.bib')))).toBe(
      canonicalHashesBefore.get('references.bib'),
    );

    // Accepting intro revision commits both introduction.tex and figures/ablation.png
    const accepted = acceptRevisions(dir, human, [introRev.revisionId]);
    expect(accepted.copiedAssets).toEqual(['figures/ablation.png']);
    expect(fs.readFileSync(path.join(dir, 'sections', 'introduction.tex'), 'utf8')).toContain(
      'unifying visual prose authoring',
    );
    expect(fs.existsSync(path.join(dir, 'figures', 'ablation.png'))).toBe(true);
  });

  it('supports incremental captures without duplicating hunks and clean discardSession', () => {
    const dir = copyBasicPaper();
    const human = { kind: 'human' as const, name: 'alice' };
    const agent = { kind: 'agent' as const, name: 'codex' };

    const { session, stagingDir } = startSession(dir, agent, { name: 'iterative-edit' });
    const stagedConclusion = path.join(stagingDir, 'sections', 'conclusion.tex');

    // Pass 1
    fs.appendFileSync(stagedConclusion, '\nFirst incremental sentence.\n');
    const cap1 = captureSession(dir, agent, session.sessionId, { incremental: true });
    expect(cap1.revisions).toHaveLength(1);
    expect(readCurrentState(dir).sessions.get(session.sessionId)?.status).toBe('active');

    // Pass 2: only captures second edit and depends on cap1 revision
    fs.appendFileSync(stagedConclusion, 'Second incremental sentence.\n');
    const cap2 = captureSession(dir, agent, session.sessionId, { incremental: true });
    expect(cap2.revisions).toHaveLength(1);
    expect(cap2.revisions[0]!.sourceOps[0]!.replacement).toBe('Second incremental sentence.\n');
    expect(cap2.revisions[0]!.sourceOps[0]!.replacement).not.toContain('First incremental');
    expect(cap2.revisions[0]!.dependsOnRevisionIds).toEqual([cap1.revisions[0]!.revisionId]);

    // Accepting cap2 commits both cap1 and cap2 in order via dependency closure
    const res = acceptRevisions(dir, human, [cap2.revisions[0]!.revisionId]);
    expect(res.acceptedRevisionIds).toEqual([
      cap1.revisions[0]!.revisionId,
      cap2.revisions[0]!.revisionId,
    ]);
    const finalConclusion = fs.readFileSync(path.join(dir, 'sections', 'conclusion.tex'), 'utf8');
    expect(finalConclusion).toContain('First incremental sentence.');
    expect(finalConclusion).toContain('Second incremental sentence.');

    // Discard cleans up staging dir without erasing captured batches
    const discarded = discardSession(dir, human, session.sessionId);
    expect(discarded.status).toBe('discarded');
    expect(fs.existsSync(stagingDir)).toBe(false);
    expect(readCurrentState(dir).batches.size).toBe(2);
    expect(() => getSessionStatus(dir, session.sessionId)).toThrowError(SessionError);
  });

  it('links captured revisions to the comments they answer (P10)', () => {
    const dir = copyBasicPaper();
    const human = { kind: 'human' as const, name: 'alice' };
    const agent = { kind: 'agent' as const, name: 'codex' };
    const comment = createComment(dir, human, {
      body: 'Tighten the conclusion.',
      anchor: { relPath: 'sections/conclusion.tex', from: 0, to: 10 },
    });

    const { session, stagingDir } = startSession(dir, agent, { name: 'answer-comment' });
    fs.appendFileSync(path.join(stagingDir, 'sections', 'conclusion.tex'), '\nShorter.\n');
    expect(() =>
      captureSession(dir, agent, session.sessionId, { commentIds: ['C-missing'] }),
    ).toThrow(/Referenced comment not found: C-missing/);

    const captured = captureSession(dir, agent, session.sessionId, {
      commentIds: [comment.commentId],
    });
    expect(captured.revisions[0]!.commentIds).toEqual([comment.commentId]);
    expect(readCurrentState(dir).comments.get(comment.commentId)!.linkedRevisionIds).toEqual([
      captured.revisions[0]!.revisionId,
    ]);
  });
});

describe('session capture on a two-document project (D: P9, P3, P11)', () => {
  const FIXTURE = fileURLToPath(new URL('../../../tests/fixtures/two-doc-paper', import.meta.url));
  const agent = { kind: 'agent' as const, name: 'agent' };

  function twoDocProject(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-ses-two-'));
    tempDirs.push(dir);
    fs.cpSync(FIXTURE, dir, { recursive: true });
    // Unrelated project material that a session must not copy.
    fs.mkdirSync(path.join(dir, 'results'));
    fs.writeFileSync(path.join(dir, 'results', 'table.csv'), 'a,b\n1,2\n');
    initProject(dir, { rootTex: 'src/article.tex' });
    setProjectRoots(dir, [
      { path: 'src/article.tex', role: 'main' },
      { path: 'src/supplement.tex', role: 'supplement' },
    ]);
    return dir;
  }

  const listFiles = (base: string): string[] => {
    const out: string[] = [];
    const walk = (rel: string) => {
      for (const entry of fs.readdirSync(path.join(base, rel), { withFileTypes: true })) {
        const child = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(child);
        else out.push(child);
      }
    };
    walk('');
    return out.sort();
  };

  it("P9: copies only the documents' folders, without backups or unrelated folders", () => {
    const dir = twoDocProject();
    const { stagingDir, fileCount } = startSession(dir, agent, { name: 'scoped' });
    const files = listFiles(stagingDir);
    expect(files).toContain('src/article.tex');
    expect(files).toContain('src/supplement.tex');
    expect(files).toContain('src/figures/main/diagram.png');
    expect(files.some((f) => f.startsWith('results/'))).toBe(false);
    expect(files.some((f) => f.startsWith('src/backup_old/'))).toBe(false);
    expect(fileCount).toBe(files.length);
  });

  it('leaves older render output folders out of the editable copy', () => {
    const dir = copyBasicPaper();
    fs.mkdirSync(path.join(dir, 'rendered_main'));
    fs.writeFileSync(path.join(dir, 'rendered_main', 'main.pdf'), '%PDF-1.4\n%%EOF\n');
    const { stagingDir } = startSession(dir, agent, { name: 'no-render-output' });
    expect(fs.existsSync(path.join(stagingDir, 'main.tex'))).toBe(true);
    expect(fs.existsSync(path.join(stagingDir, 'rendered_main'))).toBe(false);
  });

  it('P9: stages in the system temp folder when asked (or for cloud folders) and cleans up after capture', () => {
    const dir = twoDocProject();
    const { session, stagingDir } = startSession(dir, agent, { name: 'temp', staging: 'temp' });
    expect(path.resolve(stagingDir).startsWith(path.resolve(os.tmpdir()))).toBe(true);
    expect(
      fs.existsSync(path.join(dir, 'palimtex', 'staging', 'sessions', session.sessionId)),
    ).toBe(false);
    fs.appendFileSync(
      path.join(stagingDir, 'src', 'sections', 'findings.tex'),
      'One more sentence.\n',
    );
    expect(getSessionStatus(dir, session.sessionId).modifiedText).toEqual([
      'src/sections/findings.tex',
    ]);
    captureSession(dir, agent, session.sessionId);
    expect(fs.existsSync(stagingDir)).toBe(false);
    expect(
      defaultStagingLocation('/Users/a/Library/CloudStorage/GoogleDrive-x/My Drive/paper'),
    ).toBe('temp');
    expect(defaultStagingLocation('/Users/a/Dropbox/paper')).toBe('temp');
    expect(defaultStagingLocation('/Users/a/code/paper')).toBe('project');
  });

  it('P9: a final capture removes the in-project copy too; an incremental one keeps it', () => {
    const dir = twoDocProject();
    const { session, stagingDir } = startSession(dir, agent, { name: 'inc', staging: 'project' });
    const findings = path.join(stagingDir, 'src', 'sections', 'findings.tex');
    fs.appendFileSync(findings, 'First.\n');
    captureSession(dir, agent, session.sessionId, { incremental: true });
    expect(fs.existsSync(stagingDir)).toBe(true);
    fs.appendFileSync(findings, 'Second.\n');
    captureSession(dir, agent, session.sessionId);
    expect(fs.existsSync(stagingDir)).toBe(false);
    expect(
      fs.existsSync(
        path.join(dir, 'palimtex', 'staging', 'sessions', `${session.sessionId}.baseline.json`),
      ),
    ).toBe(false);
  });

  it.each([
    [
      'a path with folders and no extension',
      '\\includegraphics[width=0.4\\linewidth]{figures/main/new_plot}',
    ],
    [
      'a bare name through \\graphicspath',
      '\\graphicspath{{figures/main/}}\n\\includegraphics{new_plot}',
    ],
    ['the file name with its extension', '\\includegraphics{figures/main/new_plot.png}'],
  ])('P3: a new figure included as %s travels with that .tex suggestion', (_label, include) => {
    const dir = twoDocProject();
    const { session, stagingDir } = startSession(dir, agent, { name: 'figure' });
    fs.writeFileSync(path.join(stagingDir, 'src', 'figures', 'main', 'new_plot.png'), PNG_BYTES);
    fs.appendFileSync(path.join(stagingDir, 'src', 'sections', 'approach.tex'), `\n${include}\n`);
    const { revisions } = captureSession(dir, agent, session.sessionId);
    expect(revisions).toHaveLength(1);
    expect(revisions[0]!.assetOps.map((a) => a.targetRelPath)).toEqual([
      'src/figures/main/new_plot.png',
    ]);
  });

  it("P3: a figure nothing references is grouped with the session's .tex suggestions and named", () => {
    const dir = twoDocProject();
    const { session, stagingDir } = startSession(dir, agent, { name: 'loose' });
    fs.writeFileSync(path.join(stagingDir, 'src', 'figures', 'supp', 'curve_c.png'), PNG_BYTES);
    fs.appendFileSync(path.join(stagingDir, 'src', 'sections', 'findings.tex'), 'More.\n');
    const { revisions } = captureSession(dir, agent, session.sessionId);
    expect(revisions).toHaveLength(2);
    const [tex, asset] = revisions;
    expect(asset!.assetOps.map((a) => a.targetRelPath)).toEqual(['src/figures/supp/curve_c.png']);
    expect(asset!.explanation).toContain('src/figures/supp/curve_c.png');
    expect(asset!.groupId).toBeDefined();
    expect(tex!.groupId).toBe(asset!.groupId);
  });

  it('P11: each card says what it changes; notes give a file its own explanation and comments', () => {
    const dir = twoDocProject();
    const c = createComment(
      dir,
      { kind: 'human', name: 'reviewer' },
      {
        body: 'Say by how much.',
        anchor: { relPath: 'src/sections/findings.tex', from: 0, to: 8 },
      },
    );
    const { session, stagingDir } = startSession(dir, agent, {
      name: 'notes',
      instruction: 'Polish wording',
    });
    const findings = path.join(stagingDir, 'src', 'sections', 'findings.tex');
    fs.writeFileSync(findings, fs.readFileSync(findings, 'utf8').replace('shortened', 'cut'));
    fs.appendFileSync(
      path.join(stagingDir, 'src', 'sections', 'introduction.tex'),
      'A new closing sentence.\n',
    );
    const { batch, revisions } = captureSession(dir, agent, session.sessionId, {
      instruction: 'Polish wording',
      notes: {
        'src/sections/findings.tex': {
          explanation: 'State the size of the change.',
          commentIds: [c.commentId],
        },
      },
    });
    const byFile = new Map(revisions.map((r) => [r.sourceOps[0]!.relPath, r]));
    expect(byFile.get('src/sections/findings.tex')).toMatchObject({
      explanation: 'State the size of the change.',
      commentIds: [c.commentId],
    });
    const intro = byFile.get('src/sections/introduction.tex')!;
    expect(intro.explanation).not.toBe('Polish wording');
    expect(intro.explanation).toContain('src/sections/introduction.tex');
    expect(intro.explanation).toContain('added "A new closing sentence."');
    expect(batch.provenance.instruction).toBe('Polish wording');
    expect(() =>
      captureSession(dir, agent, session.sessionId, {
        notes: { 'src/nope.tex': { explanation: 'x' } },
      }),
    ).toThrow();
  });
});

describe('session staging locations are never trusted blindly (review fixes)', () => {
  const agent = { kind: 'agent' as const, name: 'agent' };

  it("a copied project cannot touch the original project's temp staging folder", () => {
    const original = copyBasicPaper();
    const { session, stagingDir } = startSession(original, agent, {
      name: 'temp',
      staging: 'temp',
    });
    fs.appendFileSync(
      path.join(stagingDir, 'sections', 'conclusion.tex'),
      '\nUnsaved agent work.\n',
    );
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-ses-copy-'));
    tempDirs.push(copy);
    fs.cpSync(original, copy, { recursive: true });

    expect(() => discardSession(copy, agent, session.sessionId)).toThrow(SessionError);
    expect(() => captureSession(copy, agent, session.sessionId)).toThrow(SessionError);
    expect(fs.readFileSync(path.join(stagingDir, 'sections', 'conclusion.tex'), 'utf8')).toContain(
      'Unsaved agent work.',
    );
    // The original still works.
    expect(getSessionStatus(original, session.sessionId).modifiedText).toEqual([
      'sections/conclusion.tex',
    ]);
  });

  it('a session record pointing somewhere else is refused, and nothing there is deleted', () => {
    const dir = copyBasicPaper();
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-not-staging-'));
    tempDirs.push(elsewhere);
    fs.writeFileSync(path.join(elsewhere, 'precious.txt'), 'keep me\n');
    transact(dir, agent, () => [
      {
        type: 'session.started',
        payload: {
          session: {
            sessionId: 'SES-099',
            name: 'crafted',
            stagingRelDir: 'x',
            stagingAbsDir: elsewhere,
            status: 'active',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
            capturedBatchIds: [],
          },
        },
      },
    ]);
    expect(() => discardSession(dir, agent, 'SES-099')).toThrow(/staging/i);
    expect(fs.readFileSync(path.join(elsewhere, 'precious.txt'), 'utf8')).toBe('keep me\n');
  });

  it('status after a final capture reports "captured" instead of failing', () => {
    const dir = copyBasicPaper();
    const { session, stagingDir } = startSession(dir, agent, { name: 'done', staging: 'project' });
    fs.appendFileSync(path.join(stagingDir, 'sections', 'conclusion.tex'), '\nDone.\n');
    captureSession(dir, agent, session.sessionId);
    expect(getSessionStatus(dir, session.sessionId)).toMatchObject({
      status: 'captured',
      modifiedText: [],
      addedText: [],
    });
  });
});
