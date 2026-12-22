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
  acceptRevisions,
  anchorPdfSelectionToSource,
  captureSourceSnapshot,
  checkMakeOriginal,
  chooseCommentAnchorCandidate,
  createComment,
  getPdfBuildStatus,
  initProject,
  listCommentAnchorCandidates,
  makeOp,
  makeProposedPdfOriginal,
  needsAnchorChoice,
  planAcceptBeforeSending,
  projectRenderDir,
  proposeRevisions,
  proposedPdfSuggestions,
  publishPdfBuild,
  readCurrentState,
  readEvents,
  rejectRevision,
  renderPdfAsync,
  resolveRenderDir,
  resolveSourceOffsetsToPdfBoxes,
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

describe('a comment made on the Proposed PDF on words only in a suggestion, once it is accepted (KF D45)', () => {
  const FROM = 'shortened the slowest station';
  const ADDED = 'waiting time at the busiest station';
  const TO = `cut the ${ADDED}`;

  /**
   * The Proposed PDF of the main text with `suggestions` pending (each `[find, replacement]` in
   * the findings), and a comment on `quote` (its `nth` place in the Proposed text) made where the
   * person was: PDF View on that build (its SyncTeX and stored sources), or the render folder's
   * Proposed copy opened from the Explorer (no SyncTeX beside it, its build known by its hash).
   */
  async function commentOnProposed(
    dir: string,
    on: 'pdf-view' | 'explorer-copy',
    opts: { suggestions?: Array<[string, string]>; quote?: string; nth?: number } = {},
  ) {
    const suggestions = opts.suggestions ?? [[FROM, TO]];
    const revisionIds = suggestions.map(([find, replacement]) =>
      suggest(dir, FINDINGS, find, replacement),
    );
    const result = await renderPdfAsync(dir, { mode: 'proposed', rootTex: MAIN });
    expect(result.ok, result.logTail).toBe(true);
    let proposedText = read(dir, FINDINGS);
    for (const [find, replacement] of suggestions) {
      proposedText = proposedText.replace(find, replacement);
    }
    const quote = opts.quote ?? ADDED;
    let offset = -1;
    for (let n = 0; n <= (opts.nth ?? 0); n += 1) offset = proposedText.indexOf(quote, offset + 1);
    const box = resolveSourceOffsetsToPdfBoxes({
      projectRoot: dir,
      shadowDir: result.shadowDir,
      pdfPath: result.pdfPath!,
      synctexPath: result.synctexPath,
      relPath: FINDINGS,
      offset,
      sourceText: proposedText,
    })!;
    expect(box).not.toBeNull();
    const selection = { page: box.page, rects: [box.rects[0]!], selectedText: quote };
    const anchored =
      on === 'pdf-view'
        ? anchorPdfSelectionToSource({
            projectRoot: dir,
            shadowDir: result.shadowDir,
            pdfPath: result.pdfPath!,
            synctexPath: result.synctexPath,
            ...selection,
            pdfBuildHash: result.pdfBuildHash,
            buildId: result.buildId,
            sourceSnapshotId: result.sourceSnapshotId,
            document: MAIN,
          })
        : anchorPdfSelectionToSource({
            projectRoot: dir,
            pdfPath: path.join(
              resolveRenderDir(dir, projectRenderDir(dir)),
              'article_proposed.pdf',
            ),
            ...selection,
            pdfBuildHash: result.pdfBuildHash,
          });
    const comment = createComment(dir, ACTOR, {
      body: 'Is this the right station?',
      anchor: { kind: 'prebuilt', anchor: { ...anchored.anchor, anchorId: 'ANC-PENDING' } },
    });
    return { revisionIds, proposedId: result.buildId!, commentId: comment.commentId };
  }

  const commentOf = (dir: string, id: string) => readCurrentState(dir).comments.get(id)!;
  const reanchorings = (dir: string, id: string) =>
    readEvents(dir).events.filter(
      (event) => event.type === 'comment.reanchored' && event.payload.commentId === id,
    );
  /** The file's text where the comment now points. */
  const textAt = (dir: string, id: string) => {
    const { relPath, from, to } = commentOf(dir, id).anchor.current;
    return read(dir, relPath!).slice(from, to);
  };

  it('original: on PDF View, Make Original places it on the words, now in the file, recorded by the person', async () => {
    const dir = project();
    const { proposedId, commentId } = await commentOnProposed(dir, 'pdf-view');
    // Made on the Proposed PDF, its words were in no file: nothing in the file to point at.
    const before = commentOf(dir, commentId).anchor;
    expect(before.current.status).toBe('orphaned');

    const result = makeProposedPdfOriginal(dir, ACTOR, proposedId);
    expect(result.render).toBeDefined();
    expect(result.placedCommentIds).toEqual([commentId]);
    const after = commentOf(dir, commentId).anchor;
    expect(after.current).toMatchObject({ status: 'valid', relPath: FINDINGS, confidence: 1 });
    expect(textAt(dir, commentId)).toBe(ADDED);
    // Where it was made stays as it was: its PDF place and its history.
    expect(after.historical).toEqual(before.historical);
    expect(after.current.pdf).toEqual(before.current.pdf);
    expect(reanchorings(dir, commentId).map((event) => event.actor)).toEqual([
      expect.objectContaining(ACTOR),
    ]);
  }, 60000);

  it("v1: on the render folder's Proposed copy opened from the Explorer, accepting places it too", async () => {
    const dir = project();
    const { revisionIds, commentId } = await commentOnProposed(dir, 'explorer-copy');
    expect(commentOf(dir, commentId).anchor).toMatchObject({
      kind: 'pdf_only',
      current: { status: 'pdf_only' },
    });
    expect(needsAnchorChoice(commentOf(dir, commentId))).toBe(false);

    const result = acceptRevisions(dir, ACTOR, revisionIds);
    expect(result.placedCommentIds).toEqual([commentId]);
    expect(commentOf(dir, commentId).anchor).toMatchObject({
      kind: 'pdf_region',
      current: { status: 'valid', relPath: FINDINGS },
    });
    expect(textAt(dir, commentId)).toBe(ADDED);
  }, 60000);

  it('v2: the suggestion rejected, the comment stays as it was (guard)', async () => {
    const dir = project();
    const { revisionIds, commentId } = await commentOnProposed(dir, 'pdf-view');
    const before = commentOf(dir, commentId).anchor;
    rejectRevision(dir, ACTOR, revisionIds[0]!);
    expect(commentOf(dir, commentId).anchor).toEqual(before);
    expect(reanchorings(dir, commentId)).toEqual([]);
  }, 60000);

  it('v3: words in the file all along, and words another accepted suggestion did not add, are left as they are (guard)', async () => {
    const dir = project();
    const { proposedId, commentId: onAdded } = await commentOnProposed(dir, 'pdf-view');
    const onKept = createComment(dir, ACTOR, {
      body: 'Which shifts?',
      anchor: { relPath: FINDINGS, ...where(dir, FINDINGS, 'Error rates by shift') },
    }).commentId;
    const keptBefore = commentOf(dir, onKept).anchor;
    // The supplement's suggestion accepted: the findings' words are still only suggested.
    const inSupplement = suggest(
      dir,
      SUPP,
      'Error rate by shift.',
      'Error rate by shift and line.',
    );
    const result = acceptRevisions(dir, ACTOR, [inSupplement]);
    expect(result.placedCommentIds).toBeUndefined();
    expect(commentOf(dir, onAdded).anchor.current.status).toBe('orphaned');
    // The findings' suggestion accepted: only the comment on its words moves.
    makeProposedPdfOriginal(dir, ACTOR, proposedId);
    expect(commentOf(dir, onAdded).anchor.current.status).toBe('valid');
    // The other is on the words it was made on, further down by what was added above them: moved
    // along with them once, not placed by anyone (KF D120; at its old place it was on others).
    const added = TO.length - FROM.length;
    const { from, to } = keptBefore.current as { from: number; to: number };
    expect(textAt(dir, onKept)).toBe('Error rates by shift');
    expect(commentOf(dir, onKept).anchor).toEqual({
      ...keptBefore,
      current: {
        ...keptBefore.current,
        from: from + added,
        to: to + added,
        prefix: read(dir, FINDINGS).slice(from + added - 40, from + added),
        baseSha256: sha256(read(dir, FINDINGS)),
      },
    });
    expect(reanchorings(dir, onKept).map((event) => event.payload.carried)).toEqual([true]);
  }, 60000);

  it('v4: the words added in two places: the person is offered both, and choosing one places it', async () => {
    const dir = project();
    const { revisionIds, commentId } = await commentOnProposed(dir, 'explorer-copy', {
      suggestions: [
        [FROM, TO],
        ['are reported in', `and the ${ADDED} are reported in`],
      ],
      nth: 1,
    });
    const result = acceptRevisions(dir, ACTOR, revisionIds);
    expect(result.placedCommentIds).toBeUndefined();
    expect(result.ambiguousCommentIds).toEqual([commentId]);
    const comment = commentOf(dir, commentId);
    expect(comment.anchor.current).toMatchObject({ status: 'ambiguous', candidateCount: 2 });
    expect(needsAnchorChoice(comment)).toBe(true);
    const candidates = listCommentAnchorCandidates(dir, comment);
    expect(candidates.map((c) => [c.relPath, c.line])).toEqual([
      [FINDINGS, 2],
      [FINDINGS, 3],
    ]);
    chooseCommentAnchorCandidate(dir, ACTOR, commentId, { candidate: 2 });
    expect(commentOf(dir, commentId).anchor.current).toMatchObject({ status: 'valid' });
    expect(textAt(dir, commentId)).toBe(ADDED);
    expect(commentOf(dir, commentId).anchor.current.from).toBe(candidates[1]!.from);
  }, 60000);
});

describe('what Send to Agent asks about before sending (KF D45)', () => {
  const ids = (list: Array<{ revisionId: string }>) => list.map((r) => r.revisionId);
  const commentOn = (dir: string, relPath: string, quote: string) =>
    createComment(dir, ACTOR, {
      body: 'A question.',
      anchor: { relPath, ...where(dir, relPath, quote) },
    }).commentId;

  it('each document of the comments sent, with its pending suggestions; its newest Proposed PDF when it still shows them', async () => {
    const dir = project();
    const inMain = suggest(dir, FINDINGS, 'The second layout', 'The new layout');
    const inSupp = suggest(dir, SUPP, 'Error rate by shift.', 'Error rate by shift and line.');
    const onMain = commentOn(dir, FINDINGS, 'Error rates by shift');
    const onSupp = commentOn(dir, SUPP, 'Error rate by shift.');
    // Nothing built yet: the main text's Original is compiled after accepting.
    expect(planAcceptBeforeSending(dir, { items: [{ commentId: onMain }] })).toEqual([
      { document: MAIN, suggestions: [expect.objectContaining({ revisionId: inMain })] },
    ]);
    const proposedId = await buildProposed(dir);
    const plan = planAcceptBeforeSending(dir, {
      items: [{ commentId: onMain }, { commentId: onSupp }],
    });
    expect(plan.map((doc) => [doc.document, ids(doc.suggestions), doc.proposedBuildId])).toEqual([
      [MAIN, [inMain], proposedId],
      [SUPP, [inSupp], undefined],
    ]);
    // Narrowed to the supplement: only its own.
    expect(
      planAcceptBeforeSending(dir, { items: [{ commentId: onMain }], document: SUPP }).map(
        (doc) => doc.document,
      ),
    ).toEqual([SUPP]);
    // A suggestion made since: the Proposed PDF no longer shows them all.
    const later = suggest(dir, FINDINGS, 'shortened', 'cut');
    expect(planAcceptBeforeSending(dir, { items: [{ commentId: onMain }] })).toEqual([
      {
        document: MAIN,
        suggestions: [
          expect.objectContaining({ revisionId: inMain }),
          expect.objectContaining({ revisionId: later }),
        ],
      },
    ]);
  }, 60000);

  it('KF-D116 v8: the person’s changes sent to be checked are not offered to be accepted first', () => {
    const dir = project();
    const toCheck = suggest(dir, FINDINGS, 'The second layout', 'The new layout');
    const other = suggest(dir, FINDINGS, 'shortened', 'cut');
    const onMain = commentOn(dir, FINDINGS, 'Error rates by shift');
    const plan = planAcceptBeforeSending(dir, {
      items: [{ commentId: onMain }],
      checks: [toCheck],
    });
    expect(plan.flatMap((doc) => ids(doc.suggestions))).toEqual([other]);
    expect(
      planAcceptBeforeSending(dir, { items: [{ commentId: onMain }], checks: [toCheck, other] }),
    ).toEqual([]);
  });

  it('nothing pending on the documents sent: nothing to ask (guard)', () => {
    const dir = project();
    suggest(dir, SUPP, 'Error rate by shift.', 'Error rate by shift and line.');
    const onMain = commentOn(dir, FINDINGS, 'Error rates by shift');
    expect(planAcceptBeforeSending(dir, { items: [{ commentId: onMain }] })).toEqual([]);
    const rejected = suggest(dir, FINDINGS, 'The second layout', 'The new layout');
    rejectRevision(dir, ACTOR, rejected);
    expect(planAcceptBeforeSending(dir, { items: [{ commentId: onMain }] })).toEqual([]);
  });
});
