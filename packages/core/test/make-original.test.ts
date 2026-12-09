/**
 * Make the Proposed PDF the Original: accept the suggestions a document's Proposed PDF shows, then
 * record that same PDF as the document's newest Original, on the two-doc-paper fixture (main text
 * and supplement, so another document's suggestion can be seen to stay pending).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type EventActor,
  type ProjectFileReader,
  captureSourceSnapshot,
  checkMakeOriginal,
  createComment,
  getPdfBuildStatus,
  initProject,
  makeOp,
  makeProposedPdfOriginal,
  projectRenderDir,
  proposeRevisions,
  proposedPdfSuggestions,
  publishPdfBuild,
  readCurrentState,
  renderPdfAsync,
  resolveRenderDir,
  setProjectRoots,
  sha256,
} from '@palimtex/core';

const FIXTURE = fileURLToPath(new URL('../../../tests/fixtures/two-doc-paper', import.meta.url));
const MAIN = 'src/article.tex';
const SUPP = 'src/supplement.tex';
const FINDINGS = 'src/sections/findings.tex';
const ACTOR: EventActor = { kind: 'human', name: 'reviewer' };
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function project(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-make-original-'));
  tempDirs.push(dir);
  fs.cpSync(FIXTURE, dir, { recursive: true });
  initProject(dir, { rootTex: MAIN });
  setProjectRoots(dir, [
    { path: MAIN, role: 'main' },
    { path: SUPP, role: 'supplement' },
  ]);
  return dir;
}

function read(dir: string, relPath: string): string {
  return fs.readFileSync(path.join(dir, ...relPath.split('/')), 'utf8');
}

function where(dir: string, relPath: string, find: string): { from: number; to: number } {
  const from = read(dir, relPath).indexOf(find);
  expect(from).toBeGreaterThanOrEqual(0);
  return { from, to: from + find.length };
}

function suggest(
  dir: string,
  relPath: string,
  find: string,
  replacement: string,
  commentIds: string[] = [],
): string {
  const { from, to } = where(dir, relPath, find);
  const batch = proposeRevisions(dir, ACTOR, {
    batchName: `Edit ${relPath}`,
    origin: 'manual_suggesting',
    revisions: [
      {
        sourceOps: [makeOp(read(dir, relPath), relPath, from, to, replacement, 'replace')],
        explanation: 'test suggestion',
        commentIds,
      },
    ],
  });
  return batch.revisions[0]!.revisionId;
}

async function buildProposed(dir: string): Promise<string> {
  const result = await renderPdfAsync(dir, { mode: 'proposed', rootTex: MAIN });
  expect(result.ok, result.logTail).toBe(true);
  expect(result.buildId).toBeDefined();
  return result.buildId!;
}

/** The `code` of the error `run` throws. */
function codeOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

describe('makeProposedPdfOriginal', () => {
  it('accepts the suggestions a Proposed PDF shows and records that same PDF as the newest Original', async () => {
    const dir = project();
    const plain = createComment(dir, ACTOR, {
      body: 'Say which layout this is.',
      anchor: { relPath: FINDINGS, ...where(dir, FINDINGS, 'The second layout') },
    });
    const answered = createComment(dir, ACTOR, {
      body: 'Shorter, please.',
      anchor: { relPath: FINDINGS, ...where(dir, FINDINGS, 'shortened the slowest station') },
    });
    const inMain = suggest(
      dir,
      FINDINGS,
      'shortened the slowest station',
      'cut the time of the slowest station',
      [answered.commentId],
    );
    const inSupplement = suggest(
      dir,
      SUPP,
      'Error rate by shift.',
      'Error rate by shift and line.',
    );
    const supplementBefore = read(dir, SUPP);
    const proposedId = await buildProposed(dir);
    const proposed = readCurrentState(dir).pdfBuilds.get(proposedId)!;
    const renderFolder = resolveRenderDir(dir, projectRenderDir(dir));
    // While its suggestion is pending, the render folder shows the main text's Proposed PDF.
    expect(fs.readdirSync(renderFolder)).toEqual(['article_proposed.pdf']);

    // Only the suggestions in the files this document read.
    expect(proposedPdfSuggestions(dir, proposedId).map((r) => r.revisionId)).toEqual([inMain]);
    expect(checkMakeOriginal(dir, proposedId).map((r) => r.revisionId)).toEqual([inMain]);

    // An agent may not decide on its own: nothing is accepted.
    expect(
      codeOf(() => makeProposedPdfOriginal(dir, { kind: 'agent', name: 'helper' }, proposedId)),
    ).toBeDefined();
    expect(readCurrentState(dir).revisions.get(inMain)?.status).toBe('pending');
    expect(read(dir, FINDINGS)).toContain('shortened the slowest station');

    const result = makeProposedPdfOriginal(dir, ACTOR, proposedId);
    expect(result.acceptedRevisionIds).toEqual([inMain]);
    expect(result.compileNeeded).toBeUndefined();
    const render = result.render!;
    expect(render.ok).toBe(true);
    expect(render.mode).toBe('canonical');

    const state = readCurrentState(dir);
    const original = state.pdfBuilds.get(render.buildId!)!;
    expect(original.buildType).toBe('canonical');
    expect(original.fromProposed).toEqual({ buildId: proposedId });
    // The PDF looked at, not a new compile.
    expect(original.pdfSha256).toBe(proposed.pdfSha256);
    expect(original.compiledAt).toBe(proposed.compiledAt);
    expect(original.sourceStateHash).toBe(proposed.sourceStateHash);
    expect(state.pdfBuildStreams.get(original.streamKey)?.latestBuildId).toBe(original.buildId);
    expect(sha256(fs.readFileSync(render.pdfPath!))).toBe(proposed.pdfSha256);
    expect(getPdfBuildStatus(dir, original.buildId).matchesCurrentSource).toBe(true);

    // The render folder's latest copy of the document is that PDF, and its Proposed copy is gone
    // with nothing of the main text pending (the supplement's suggestion is its own).
    const latestCopy = path.join(renderFolder, 'article.pdf');
    expect(sha256(fs.readFileSync(latestCopy))).toBe(proposed.pdfSha256);
    expect(fs.readdirSync(renderFolder)).toEqual(['article.pdf']);

    // The files changed to match it; the other document and the comments did not.
    expect(read(dir, FINDINGS)).toContain('cut the time of the slowest station');
    expect(state.revisions.get(inMain)?.status).toBe('accepted');
    expect(state.revisions.get(inSupplement)?.status).toBe('pending');
    expect(read(dir, SUPP)).toBe(supplementBefore);
    expect(state.comments.get(plain.commentId)?.status).toBe('open');
    expect(state.comments.get(answered.commentId)?.status).toBe('addressed');
  });

  it('refuses a Proposed PDF with no suggestion in it, and one that no longer shows the suggestions', async () => {
    const dir = project();
    suggest(dir, SUPP, 'Error rate by shift.', 'Error rate by shift and line.');
    const proposedId = await buildProposed(dir);
    expect(proposedPdfSuggestions(dir, proposedId)).toEqual([]);
    expect(codeOf(() => checkMakeOriginal(dir, proposedId))).toBe('NO_SUGGESTIONS_IN_PDF');
    expect(codeOf(() => makeProposedPdfOriginal(dir, ACTOR, proposedId))).toBe(
      'NO_SUGGESTIONS_IN_PDF',
    );

    // A suggestion made after it was built: it does not show what would be accepted.
    const later = suggest(dir, FINDINGS, 'The second layout', 'The new layout');
    expect(codeOf(() => makeProposedPdfOriginal(dir, ACTOR, proposedId))).toBe(
      'PROPOSED_PDF_OUTDATED',
    );
    expect(readCurrentState(dir).revisions.get(later)?.status).toBe('pending');
    expect(read(dir, FINDINGS)).toContain('The second layout');

    // Its PDF gone.
    const build = readCurrentState(dir).pdfBuilds.get(proposedId)!;
    fs.rmSync(path.join(dir, ...build.artifacts.pdfRelPath!.split('/')));
    expect(codeOf(() => makeProposedPdfOriginal(dir, ACTOR, proposedId))).toBe('PROPOSED_PDF_GONE');
  });

  it('refuses a build that is not a Proposed PDF, and an unknown build', () => {
    const dir = project();
    const snapshot = captureSourceSnapshot(dir, { rootTex: MAIN });
    const pdfPath = path.join(dir, 'compiled.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\n% an Original\ntrailer\n<<>>\n%%EOF\n');
    const original = publishPdfBuild(dir, ACTOR, {
      rootTex: MAIN,
      buildType: 'canonical',
      compiledAt: '2026-12-08T09:00:00.000Z',
      sourceSnapshotId: snapshot.manifest.snapshotId,
      sourceStateHash: snapshot.inventory.sourceStateHash,
      compileRootRelPath: '.',
      pdfPath,
    });
    expect(codeOf(() => makeProposedPdfOriginal(dir, ACTOR, original.buildId))).toBe(
      'NOT_A_PROPOSED_PDF',
    );
    expect(codeOf(() => makeProposedPdfOriginal(dir, ACTOR, 'BLD-999'))).toBe('BUILD_NOT_FOUND');
  });

  it('a file the PDF read changed after the check: accepts, records no Original, and names the file', async () => {
    const dir = project();
    const inMain = suggest(dir, FINDINGS, 'The second layout', 'The new layout');
    const proposedId = await buildProposed(dir);

    // Changed on disk while the reader still has the old text (a kept reader not yet told).
    const approach = 'src/sections/approach.tex';
    const before = read(dir, approach);
    fs.writeFileSync(path.join(dir, ...approach.split('/')), `${before}\nA sentence added.\n`);
    const approachFile = path.join(dir, ...approach.split('/'));
    const staleReader: ProjectFileReader = (file) => ({
      data:
        fs.realpathSync(file) === fs.realpathSync(approachFile)
          ? Buffer.from(before)
          : fs.readFileSync(file),
    });

    const result = makeProposedPdfOriginal(dir, ACTOR, proposedId, { readFile: staleReader });
    expect(result.acceptedRevisionIds).toEqual([inMain]);
    expect(result.render).toBeUndefined();
    expect(result.compileNeeded).toContain('sections/approach.tex');
    const state = readCurrentState(dir);
    expect(state.revisions.get(inMain)?.status).toBe('accepted');
    expect([...state.pdfBuilds.values()].filter((b) => b.buildType === 'canonical')).toEqual([]);
  });
});
