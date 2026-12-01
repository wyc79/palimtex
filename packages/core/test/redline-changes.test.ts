import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type EventActor,
  captureSourceSnapshot,
  eventsChangeProposedPdf,
  hasPendingRedlineChanges,
  initProject,
  listPdfBuilds,
  makeOp,
  organizeRenderFolder,
  planRenderFolderOrganize,
  proposeRevisions,
  pruneStaleRedlineCopies,
  publishPdfBuild,
  rejectRevision,
  renderPdf,
  sha256,
} from '@palimtex/core';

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

function publishRedline(dir: string, pdfBody: string) {
  const snapshot = captureSourceSnapshot(dir, { rootTex: 'main.tex' });
  const pdfPath = path.join(dir, 'compiled-redline.pdf');
  fs.writeFileSync(pdfPath, `%PDF-1.4\n% ${pdfBody}\ntrailer\n<<>>\n%%EOF\n`);
  return publishPdfBuild(dir, ACTOR, {
    rootTex: 'main.tex',
    buildType: 'redline',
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

  it('skips the Redline compile without changes and files away a stale top-level copy', () => {
    const dir = makePaper();
    const renderFolder = path.join(dir, 'palimtex', 'rendered');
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
    const archived = fs
      .readdirSync(path.join(renderFolder, 'archive'), { recursive: true })
      .map(String)
      .filter((name) => name.endsWith('.pdf'));
    expect(archived).toHaveLength(1);
    expect(archived[0]).toMatch(/main_redline_\d{6}\.pdf$/);
    expect(sha256(fs.readFileSync(path.join(renderFolder, 'archive', archived[0]!)))).toBe(
      staleHash,
    );
  });

  it('deletes a stale top-level copy identical to an archived build and keeps current ones', () => {
    const dir = makePaper();
    const build = publishRedline(dir, 'recorded');
    const top = path.join(dir, 'palimtex', 'rendered', 'main_redline.pdf');
    fs.copyFileSync(path.join(dir, ...build.artifacts.pdfRelPath!.split('/')), top);

    const revisionId = suggest(dir, 'sections/methods.tex', 'Methodology', 'Approach');
    expect(pruneStaleRedlineCopies(dir)).toEqual({ removed: [], filed: [] });
    expect(fs.existsSync(top)).toBe(true);

    rejectRevision(dir, ACTOR, revisionId);
    expect(pruneStaleRedlineCopies(dir)).toEqual({
      removed: ['palimtex/rendered/main_redline.pdf'],
      filed: [],
    });
    expect(fs.existsSync(top)).toBe(false);
    expect(fs.existsSync(path.join(dir, ...build.artifacts.pdfRelPath!.split('/')))).toBe(true);
  });

  it('Organize neither restores nor keeps a Redline copy without pending changes', () => {
    const dir = makePaper();
    const build = publishRedline(dir, 'recorded');
    expect(planRenderFolderOrganize(dir).missingLatestCopies).toEqual([]);

    const top = path.join(dir, 'palimtex', 'rendered', 'main_redline.pdf');
    fs.copyFileSync(path.join(dir, ...build.artifacts.pdfRelPath!.split('/')), top);
    const plan = planRenderFolderOrganize(dir);
    expect(plan.staleRedlineCopies).toEqual(['palimtex/rendered/main_redline.pdf']);
    expect(plan.isOrganized).toBe(false);

    organizeRenderFolder(dir, ACTOR);
    expect(fs.existsSync(top)).toBe(false);
    expect(planRenderFolderOrganize(dir).isOrganized).toBe(true);

    suggest(dir, 'sections/methods.tex', 'Methodology', 'Approach');
    expect(planRenderFolderOrganize(dir).missingLatestCopies).toEqual([
      'palimtex/rendered/main_redline.pdf',
    ]);
  });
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
