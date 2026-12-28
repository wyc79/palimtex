import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Change, diffWordsWithSpace } from 'diff';
import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type EventActor,
  ReplacedFileChangedError,
  ReviewError,
  SimulatedCrashError,
  type SourceOp,
  TransactionError,
  acceptAndSettle,
  acceptBatch,
  acceptRevisions,
  applyOps,
  captureSession,
  carryAnchor,
  checkRevisionsAgainstDisk,
  checkUnsavedBuffers,
  closeAppliedRevision,
  commentThread,
  createComment,
  createSourceAnchor,
  deleteCheckpoint,
  describeDecision,
  detectOverlappingComments,
  finishAnsweredComments,
  followAnchor,
  initProject,
  listKeptTexts,
  makeOp,
  makeTodo,
  proposeRevisions,
  putKeptTextBack,
  readCommentThreads,
  readCurrentState,
  readEvents,
  readKeptText,
  readUnsentAgentItems,
  reanchorComment,
  recoverIncompleteTransaction,
  referenceExistingAsset,
  rejectAndInstruct,
  rejectRevision,
  replyComment,
  requestAgent,
  resolveComment,
  reviewSettings,
  revisionsToAccept,
  sha256,
  stageAsset,
  startSession,
  supersedeRevisions,
  updateReviewSettings,
} from '@palimtex/core';
import { placingWork } from '../src/anchors/index.js';
import { withoutComputer } from '../src/events/names.js';
import { findBlob } from '../src/snapshots/blobs.js';
import { damageLine, ownFile } from './support/history.js';

/**
 * Each time two texts were compared word by word: with which limit, whether that was reached, and
 * how many words differed as far as it came, whose square the time grows with.
 */
const { compared } = vi.hoisted(() => ({
  compared: [] as { most: number | undefined; isGivenUp: boolean; differ: number }[],
}));
vi.mock('diff', async (load) => {
  const diff = await load<typeof import('diff')>();
  const compare = diff.diffWordsWithSpace as (
    before: string,
    after: string,
    options?: { maxEditLength?: number },
  ) => Change[] | undefined;
  return {
    ...diff,
    diffWordsWithSpace: (...asked: Parameters<typeof compare>) => {
      const parts = compare(...asked);
      const most = asked[2]?.maxEditLength;
      const changed = parts?.filter(({ added, removed }) => added || removed);
      const differ = changed?.reduce((n, { count }) => n + count, 0) ?? most!;
      compared.push({ most, isGivenUp: parts === undefined, differ });
      return parts;
    },
  };
});

const BASIC_PAPER = fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url));
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

const tempDirs: string[] = [];

function copyBasicPaper(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-tx-'));
  tempDirs.push(dir);
  fs.cpSync(BASIC_PAPER, dir, { recursive: true });
  initProject(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('asset staging, WAL transactions, and crash recovery (T1.6)', () => {
  it('stages asset, rolls back crash after assets_copied and sources_applied, then commits cleanly', () => {
    const dir = copyBasicPaper();
    const human = { kind: 'human' as const, name: 'alice' };
    const agent = { kind: 'agent' as const, name: 'claude' };

    const resultsRel = 'sections/results.tex';
    const resultsAbs = path.join(dir, resultsRel);
    const resultsBefore = fs.readFileSync(resultsAbs, 'utf8');
    const resultsShaBefore = sha256(resultsBefore);

    const extPngPath = path.join(dir, '..', `ablation-${Date.now()}.png`);
    fs.writeFileSync(extPngPath, PNG_BYTES);
    tempDirs.push(extPngPath);

    const stagedAsset = stageAsset(dir, extPngPath, 'figures/ablation-new.png', 'import_new');
    expect(stagedAsset.stagedRelPath?.startsWith('palimtex/staging/assets/')).toBe(true);
    const canonicalNewAssetAbs = path.join(dir, 'figures', 'ablation-new.png');
    expect(fs.existsSync(canonicalNewAssetAbs)).toBe(false);

    const anchorIdx = resultsBefore.indexOf('\\end{figure}');
    const c1 = createComment(dir, human, {
      body: 'Add ablation figure',
      anchor: { relPath: resultsRel, from: anchorIdx, to: anchorIdx + '\\end{figure}'.length },
    });

    const figSnippet =
      '\n\\begin{figure}[t]\n\\centering\n\\includegraphics[width=\\linewidth]{ablation-new}\n\\caption{Ablation study.}\n\\label{fig:ablation}\n\\end{figure}\n';
    const insertOp = makeOp(
      resultsBefore,
      resultsRel,
      resultsBefore.length,
      resultsBefore.length,
      figSnippet,
      'figure_insert',
    );

    const proposed = proposeRevisions(dir, agent, {
      batchName: 'Add ablation figure',
      revisions: [
        {
          commentIds: [c1.commentId],
          sourceOps: [insertOp],
          assetOps: [stagedAsset],
          explanation: 'Stage new ablation figure and add figure environment.',
        },
      ],
    });
    const revId = proposed.revisions[0]!.revisionId;

    // Canonical files still untouched before accept
    expect(sha256(fs.readFileSync(resultsAbs, 'utf8'))).toBe(resultsShaBefore);
    expect(fs.existsSync(canonicalNewAssetAbs)).toBe(false);

    // 1) Simulate crash after assets_copied
    expect(() =>
      acceptRevisions(dir, human, [revId], { failAfterStep: 'assets_copied' }),
    ).toThrowError(SimulatedCrashError);
    expect(fs.existsSync(canonicalNewAssetAbs)).toBe(true);
    expect(sha256(fs.readFileSync(resultsAbs, 'utf8'))).toBe(resultsShaBefore);

    // Accepting again while journal is unrecovered must refuse
    expect(() => acceptRevisions(dir, human, [revId])).toThrowError(TransactionError);

    // Recovery rolls back orphaned target asset and preserves staged asset for retry
    const rec1 = recoverIncompleteTransaction(dir);
    expect(rec1.recovered).toBe(true);
    expect(rec1.action).toBe('rolled_back');
    expect(fs.existsSync(canonicalNewAssetAbs)).toBe(false);
    expect(fs.existsSync(path.join(dir, stagedAsset.stagedRelPath!))).toBe(true);
    expect(sha256(fs.readFileSync(resultsAbs, 'utf8'))).toBe(resultsShaBefore);

    // 2) Simulate crash after sources_applied -> recovery restores .tex byte-exact and removes asset
    expect(() =>
      acceptRevisions(dir, human, [revId], { failAfterStep: 'sources_applied' }),
    ).toThrowError(SimulatedCrashError);
    expect(sha256(fs.readFileSync(resultsAbs, 'utf8'))).not.toBe(resultsShaBefore);

    const rec2 = recoverIncompleteTransaction(dir);
    expect(rec2.recovered).toBe(true);
    expect(rec2.action).toBe('rolled_back');
    expect(sha256(fs.readFileSync(resultsAbs, 'utf8'))).toBe(resultsShaBefore);
    expect(fs.existsSync(canonicalNewAssetAbs)).toBe(false);

    // 3) Clean accept commits asset + .tex, deletes staged copy + journal, marks comment addressed
    const accepted = acceptRevisions(dir, human, [revId]);
    expect(accepted.acceptedRevisionIds).toEqual([revId]);
    expect(accepted.copiedAssets).toEqual(['figures/ablation-new.png']);
    expect(fs.existsSync(canonicalNewAssetAbs)).toBe(true);
    expect(sha256(fs.readFileSync(canonicalNewAssetAbs))).toBe(sha256(PNG_BYTES));
    expect(fs.readFileSync(resultsAbs, 'utf8')).toContain('ablation-new');
    expect(fs.existsSync(path.join(dir, stagedAsset.stagedRelPath!))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'palimtex', 'state', 'tx-journal.json'))).toBe(false);

    const finalState = readCurrentState(dir);
    expect(finalState.revisions.get(revId)?.status).toBe('accepted');
    expect(finalState.comments.get(c1.commentId)?.status).toBe('addressed');
  });

  it('protects reference_existing canonical assets on rejection and enforces unsaved-buffer + human guards', () => {
    const dir = copyBasicPaper();
    const human = { kind: 'human' as const, name: 'alice' };
    const agent = { kind: 'agent' as const, name: 'codex' };

    const archAbs = path.join(dir, 'figures', 'architecture.png');
    const archShaBefore = sha256(fs.readFileSync(archAbs));

    const extPngPath = path.join(dir, '..', `tmp-fig-${Date.now()}.png`);
    fs.writeFileSync(extPngPath, PNG_BYTES);
    tempDirs.push(extPngPath);

    const existingRef = referenceExistingAsset(dir, 'figures/architecture.png');
    const newStaged = stageAsset(dir, extPngPath, 'figures/temp-extra.png', 'import_new');

    const introRel = 'sections/introduction.tex';
    const introBefore = fs.readFileSync(path.join(dir, introRel), 'utf8');
    const op = makeOp(
      introBefore,
      introRel,
      introBefore.length,
      introBefore.length,
      '\n% note\n',
      'insert',
    );

    const proposed = proposeRevisions(dir, agent, {
      revisions: [
        {
          sourceOps: [op],
          assetOps: [existingRef, newStaged],
          explanation: 'Reference architecture.png and stage temp-extra.png',
        },
      ],
    });
    const revId = proposed.revisions[0]!.revisionId;

    // Agent cannot accept
    expect(() => acceptRevisions(dir, agent, [revId])).toThrowError(ReviewError);

    // Unsaved editor buffer blocks accept
    const buffersPath = path.join(dir, 'palimtex', 'state', 'editor-buffers.json');
    fs.writeFileSync(buffersPath, JSON.stringify({ buffers: { [introRel]: { isDirty: true } } }));
    expect(checkUnsavedBuffers(dir, [introRel])).toEqual({ blocked: true, dirtyPaths: [introRel] });
    expect(() => acceptRevisions(dir, human, [revId])).toThrowError(TransactionError);
    fs.rmSync(buffersPath);

    // Reject deletes ONLY staged temp-extra.png; canonical architecture.png stays SHA-256 identical
    rejectRevision(dir, human, revId, 'Not needed');
    expect(fs.existsSync(path.join(dir, newStaged.stagedRelPath!))).toBe(false);
    expect(fs.existsSync(archAbs)).toBe(true);
    expect(sha256(fs.readFileSync(archAbs))).toBe(archShaBefore);
  });

  it('accepts nothing when suggestions accepted together overlap (OP_VALIDATION_FAILED)', () => {
    const dir = copyBasicPaper();
    const human = { kind: 'human' as const, name: 'alice' };
    const rel = 'sections/methods.tex';
    const abs = path.join(dir, rel);
    const before = fs.readFileSync(abs, 'utf8');
    const suggest = (find: string, replacement: string) => {
      const from = before.indexOf(find);
      expect(from).toBeGreaterThanOrEqual(0);
      return proposeRevisions(dir, human, {
        batchName: `Edit ${find}`,
        origin: 'manual_suggesting',
        revisions: [
          {
            sourceOps: [makeOp(before, rel, from, from + find.length, replacement, 'replace')],
            explanation: 'overlapping edit',
          },
        ],
      }).revisions[0]!.revisionId;
    };
    const wide = suggest('byte-exact concatenation', 'byte-level joining');
    const narrow = suggest('exact concatenation', 'exact joining');

    let thrown: unknown;
    try {
      acceptRevisions(dir, human, [wide, narrow]);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(TransactionError);
    expect((thrown as TransactionError).code).toBe('OP_VALIDATION_FAILED');
    expect((thrown as TransactionError).message).toContain(narrow);
    expect(fs.readFileSync(abs, 'utf8')).toBe(before);
    const state = readCurrentState(dir);
    expect(state.revisions.get(wide)?.status).toBe('pending');
    expect(state.revisions.get(narrow)?.status).toBe('pending');
  });

  it('commits atomic dependency group across multiple files in topological order', () => {
    const dir = copyBasicPaper();
    const human = { kind: 'human' as const, name: 'alice' };
    const agent = { kind: 'agent' as const, name: 'claude' };

    const introRel = 'sections/introduction.tex';
    const bibRel = 'references.bib';
    const intro = fs.readFileSync(path.join(dir, introRel), 'utf8');
    const bib = fs.readFileSync(path.join(dir, bibRel), 'utf8');

    const opBib = makeOp(
      bib,
      bibRel,
      bib.length,
      bib.length,
      '\n@misc{palimtex2026,\n  title={PalimTeX},\n  year={2026}\n}\n',
      'insert',
    );
    const opIntro = makeOp(
      intro,
      introRel,
      intro.length,
      intro.length,
      '\nAdded ref \\cite{palimtex2026}.\n',
      'insert',
    );

    const proposed = proposeRevisions(dir, agent, {
      batchName: 'Grouped bib + intro',
      revisions: [
        { sourceOps: [opBib], explanation: 'Add bib entry', groupId: 'bib-grp' },
        { sourceOps: [opIntro], explanation: 'Cite new entry', groupId: 'bib-grp' },
      ],
    });

    // Accepting only the second must automatically commit the entire group
    const res = acceptRevisions(dir, human, [proposed.revisions[1]!.revisionId]);
    expect(res.acceptedRevisionIds).toEqual(proposed.revisions.map((r) => r.revisionId));
    expect(fs.readFileSync(path.join(dir, bibRel), 'utf8')).toContain('palimtex2026');
    expect(fs.readFileSync(path.join(dir, introRel), 'utf8')).toContain('palimtex2026');
  });

  it('accepts what a batch still has pending, and refuses an unknown batch or one with nothing pending', () => {
    const dir = copyBasicPaper();
    const human = { kind: 'human' as const, name: 'alice' };
    const agent = { kind: 'agent' as const, name: 'claude' };
    const introRel = 'sections/introduction.tex';
    const bibRel = 'references.bib';
    const intro = fs.readFileSync(path.join(dir, introRel), 'utf8');
    const bib = fs.readFileSync(path.join(dir, bibRel), 'utf8');
    const { batch, revisions } = proposeRevisions(dir, agent, {
      batchName: 'Three edits',
      revisions: [
        {
          sourceOps: [makeOp(intro, introRel, 0, 0, '% first invented note\n', 'insert')],
          explanation: 'Note one',
        },
        {
          sourceOps: [makeOp(bib, bibRel, bib.length, bib.length, '\n% invented\n', 'insert')],
          explanation: 'Note two',
        },
        {
          sourceOps: [
            makeOp(intro, introRel, intro.length, intro.length, '\n% last note\n', 'insert'),
          ],
          explanation: 'Note three',
        },
      ],
    });
    rejectRevision(dir, human, revisions[2]!.revisionId, 'Not this one');

    const result = acceptBatch(dir, human, batch.batchId, { reason: 'Looks right' });
    expect(result.acceptedRevisionIds).toEqual([
      revisions[0]!.revisionId,
      revisions[1]!.revisionId,
    ]);
    expect(fs.readFileSync(path.join(dir, introRel), 'utf8')).toMatch(/^% first invented note/);
    expect(fs.readFileSync(path.join(dir, introRel), 'utf8')).not.toContain('% last note');

    const refusal = (batchId: string) => {
      try {
        acceptBatch(dir, human, batchId);
      } catch (error) {
        return error instanceof ReviewError ? [error.code, error.message, error.exitCode] : error;
      }
      return 'accepted';
    };
    expect(refusal(batch.batchId)).toEqual([
      'NO_PENDING_REVISIONS',
      `Batch ${batch.batchId} has no pending revisions.`,
      2,
    ]);
    expect(refusal('BATCH-404')).toEqual(['BATCH_NOT_FOUND', 'Batch not found: BATCH-404', 2]);
  });
});

describe('KF-D158 a picture drawn again after its replacement was suggested', () => {
  const PERSON: EventActor = { kind: 'human', name: 'alice' };
  const AGENT: EventActor = { kind: 'agent', name: 'claude' };
  const OTHER_AGENT: EventActor = { kind: 'agent', name: 'codex' };
  const PLOT = 'figures/architecture.png';

  const put = (dir: string, rel: string, bytes: string) =>
    fs.writeFileSync(path.join(dir, rel), bytes);
  const read = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel), 'utf8');
  function drawn(bytes: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-drawn-'));
    tempDirs.push(dir);
    fs.writeFileSync(path.join(dir, 'plot.png'), bytes);
    return path.join(dir, 'plot.png');
  }
  const suggest = (dir: string, bytes: string, by = AGENT, target = PLOT) =>
    proposeRevisions(dir, by, {
      revisions: [
        {
          assetOps: [stageAsset(dir, drawn(bytes), target, 'replace_asset')],
          explanation: 'Larger labels',
        },
      ],
    }).revisions[0]!;
  /** As a version before this one recorded it, which did not say what it replaces. */
  const suggestAsBefore = (dir: string, bytes: string) => {
    const { replacesSha256, ...op } = stageAsset(dir, drawn(bytes), PLOT, 'replace_asset');
    expect(replacesSha256).toBe(sha256(fs.readFileSync(path.join(dir, PLOT))));
    return proposeRevisions(dir, AGENT, {
      revisions: [{ assetOps: [op], explanation: 'Larger labels' }],
    }).revisions[0]!;
  };
  const refusal = (run: () => unknown): TransactionError => {
    try {
      run();
    } catch (error) {
      return error as TransactionError;
    }
    throw new Error('It was not refused.');
  };
  const statusOf = (dir: string, id: string) => readCurrentState(dir).revisions.get(id)!.status;

  it('original: Accept leaves the newer one alone and says so; accepted anyway, it is kept', async () => {
    const dir = copyBasicPaper();
    const { revisionId } = suggest(dir, 'the agent’s picture');
    put(dir, PLOT, 'the person’s newer picture');
    const before = readEvents(dir).events.length;

    const refused = refusal(() => acceptRevisions(dir, PERSON, [revisionId]));
    expect(refused).toBeInstanceOf(ReplacedFileChangedError);
    expect(refused).toMatchObject({ code: 'REPLACED_FILE_CHANGED', relPaths: [PLOT] });
    expect(refused.message).toBe(
      `${PLOT} was changed after its replacement was suggested, so it was not replaced. Nothing was changed. Look at both, then reject the suggestion, or accept it anyway: the one there now is then kept as an earlier version of the paper.`,
    );
    expect(read(dir, PLOT)).toBe('the person’s newer picture');
    expect(statusOf(dir, revisionId)).toBe('pending');
    expect(readEvents(dir).events).toHaveLength(before);
    expect(listKeptTexts(dir)).toEqual([]);

    const { keptFiles } = acceptAndSettle(dir, PERSON, [revisionId], { replaceChanged: true });
    expect(read(dir, PLOT)).toBe('the agent’s picture');
    expect(statusOf(dir, revisionId)).toBe('accepted');
    const [kept, ...more] = listKeptTexts(dir, { file: PLOT });
    expect(more).toEqual([]);
    expect(kept).toMatchObject({ from: 'replaced-file', by: 'alice', documents: ['main.tex'] });
    expect(kept!.name).toMatch(
      /^architecture\.png as it was before another file took its place, \d{4}-/,
    );
    expect(keptFiles).toEqual([{ relPath: PLOT, checkpointId: kept!.id, name: kept!.name }]);
    expect(readKeptText(dir, kept!.id).bytes.toString()).toBe('the person’s newer picture');

    // Back again, and the agent's is kept in its turn.
    const { replaced } = await putKeptTextBack(dir, PERSON, kept!.id);
    expect(read(dir, PLOT)).toBe('the person’s newer picture');
    await putKeptTextBack(dir, PERSON, replaced.id);
    expect(read(dir, PLOT)).toBe('the agent’s picture');
    await expect(putKeptTextBack(dir, PERSON, replaced.id)).rejects.toMatchObject({
      code: 'KEPT_TEXT_ALREADY_THERE',
    });
  });

  it('v1: the one it was made to replace, or the suggested one put there by hand: no question', () => {
    for (const byHand of [undefined, 'the agent’s picture']) {
      const dir = copyBasicPaper();
      const { revisionId } = suggest(dir, 'the agent’s picture');
      if (byHand) put(dir, PLOT, byHand);
      expect(acceptRevisions(dir, PERSON, [revisionId])).not.toHaveProperty('keptFiles');
      expect(read(dir, PLOT)).toBe('the agent’s picture');
      expect(listKeptTexts(dir)).toEqual([]);
    }
  });

  it('v2: suggested before PalimTeX noted what it replaces: the one there now is kept first', () => {
    const dir = copyBasicPaper();
    const { revisionId } = suggestAsBefore(dir, 'the agent’s picture');
    put(dir, PLOT, 'the person’s newer picture');
    const { keptFiles } = acceptRevisions(dir, PERSON, [revisionId]);
    expect(read(dir, PLOT)).toBe('the agent’s picture');
    expect(keptFiles).toHaveLength(1);
    expect(readKeptText(dir, keptFiles![0]!.checkpointId).bytes.toString()).toBe(
      'the person’s newer picture',
    );

    // The same file is not kept twice; the kept one is not replaced where that fails.
    put(dir, PLOT, 'the person’s newer picture');
    const again = suggestAsBefore(dir, 'another picture').revisionId;
    expect(acceptRevisions(dir, PERSON, [again]).keptFiles).toEqual(keptFiles);
    expect(listKeptTexts(dir)).toHaveLength(1);
  });

  it('v3: it cannot be kept: nothing is replaced, and that is said in words', () => {
    const dir = copyBasicPaper();
    const { revisionId } = suggestAsBefore(dir, 'the agent’s picture');
    put(dir, PLOT, 'the person’s newer picture');
    const snapshots = path.join(dir, 'palimtex', 'snapshots');
    fs.mkdirSync(snapshots, { recursive: true });
    fs.chmodSync(snapshots, 0o555);
    const refused = refusal(() => acceptRevisions(dir, PERSON, [revisionId]));
    fs.chmodSync(snapshots, 0o755);
    expect(refused.code).toBe('FILE_NOT_KEPT');
    expect(refused.message).toBe(
      `${PLOT} would be replaced by another file, and it could not be kept as an earlier version first: permission denied. Nothing was changed. Try again, or reject the suggestion.`,
    );
    expect(read(dir, PLOT)).toBe('the person’s newer picture');
    expect(acceptRevisions(dir, PERSON, [revisionId]).keptFiles).toHaveLength(1);
  });

  it('v4: drawn again while a session worked on it, before the capture', () => {
    const dir = copyBasicPaper();
    const { session, stagingDir } = startSession(dir, AGENT, { name: 'Plots' });
    put(stagingDir, PLOT, 'the agent’s picture');
    put(dir, PLOT, 'the person’s newer picture');
    const { revisions } = captureSession(dir, AGENT, session.sessionId);
    const ids = revisions.map((rev) => rev.revisionId);
    expect(refusal(() => acceptRevisions(dir, PERSON, ids)).code).toBe('REPLACED_FILE_CHANGED');
    expect(read(dir, PLOT)).toBe('the person’s newer picture');
  });

  it('v5: a session that draws it twice: the later one, together with the first or alone', () => {
    for (const together of [true, false]) {
      const dir = copyBasicPaper();
      const { session, stagingDir } = startSession(dir, AGENT, { name: 'Plots' });
      const ids = ['a first try', 'the agent’s picture'].map((bytes) => {
        put(stagingDir, PLOT, bytes);
        const step = captureSession(dir, AGENT, session.sessionId, { incremental: true });
        return step.revisions[0]!.revisionId;
      });
      const accepted = together ? ids : [ids[1]!];
      expect(acceptRevisions(dir, PERSON, accepted)).not.toHaveProperty('keptFiles');
      expect(read(dir, PLOT)).toBe('the agent’s picture');
      expect(accepted.map((id) => statusOf(dir, id))).toEqual(accepted.map(() => 'accepted'));
      if (together) {
        expect(fs.readdirSync(path.join(dir, 'palimtex/staging/assets'))).toEqual([]);
      }
    }
  });

  it('v6: two agents suggest one each: not both at once, and the second one after the first asks', () => {
    const dir = copyBasicPaper();
    const [first, second] = [
      suggest(dir, 'one picture'),
      suggest(dir, 'another picture', OTHER_AGENT),
    ].map(({ revisionId }) => revisionId) as [string, string];
    const before = read(dir, PLOT);
    const both = refusal(() => acceptRevisions(dir, PERSON, [first, second]));
    expect(both.code).toBe('SAME_FILE_TWICE');
    expect(both.message).toMatch(/put a different file in the place of figures\/architecture\.png/);
    expect(read(dir, PLOT)).toBe(before);
    acceptRevisions(dir, PERSON, [first]);
    expect(refusal(() => acceptRevisions(dir, PERSON, [second])).code).toBe(
      'REPLACED_FILE_CHANGED',
    );
    expect(read(dir, PLOT)).toBe('one picture');
  });

  it('v7: accepted with others, all of them wait; so does a whole batch until it is said again', () => {
    const dir = copyBasicPaper();
    const intro = 'sections/introduction.tex';
    const text = read(dir, intro);
    const { batch, revisions } = proposeRevisions(dir, AGENT, {
      revisions: [
        { sourceOps: [makeOp(text, intro, 0, 0, '% A note.\n', 'insert')], explanation: 'A note' },
        {
          assetOps: [stageAsset(dir, drawn('the agent’s picture'), PLOT, 'replace_asset')],
          explanation: 'Larger labels',
        },
      ],
    });
    put(dir, PLOT, 'the person’s newer picture');
    const refused = refusal(() => acceptBatch(dir, PERSON, batch.batchId));
    expect(refused.code).toBe('REPLACED_FILE_CHANGED');
    expect(read(dir, intro)).toBe(text);
    const accepted = acceptBatch(dir, PERSON, batch.batchId, { replaceChanged: true });
    expect(accepted.acceptedRevisionIds).toHaveLength(revisions.length);
    expect(accepted.keptFiles).toHaveLength(1);
    expect(read(dir, intro)).toBe(`% A note.\n${text}`);
  });

  it('v8: a picture beside the folder of the documents that show it, and one none of them shows', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-tx-'));
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, 'src'));
    fs.mkdirSync(path.join(dir, 'figures'));
    fs.writeFileSync(
      path.join(dir, 'src/article.tex'),
      '\\documentclass{article}\n\\begin{document}\n\\includegraphics{../figures/plot}\n\\end{document}\n',
    );
    for (const rel of ['figures/plot.png', 'figures/unused.png']) put(dir, rel, `${rel} at first`);
    initProject(dir, { rootTex: 'src/article.tex' });
    for (const rel of ['figures/plot.png', 'figures/unused.png']) {
      const { revisionId } = suggest(dir, `${rel} by the agent`, AGENT, rel);
      put(dir, rel, `${rel} by the person`);
      const { keptFiles } = acceptRevisions(dir, PERSON, [revisionId], { replaceChanged: true });
      expect(read(dir, rel)).toBe(`${rel} by the agent`);
      await putKeptTextBack(dir, PERSON, keptFiles![0]!.name);
      expect(read(dir, rel)).toBe(`${rel} by the person`);
    }
  });

  it('v9: the picture is deleted since: the suggested one comes in its place, as before', () => {
    const dir = copyBasicPaper();
    const { revisionId } = suggest(dir, 'the agent’s picture');
    fs.rmSync(path.join(dir, PLOT));
    acceptRevisions(dir, PERSON, [revisionId]);
    expect(read(dir, PLOT)).toBe('the agent’s picture');
  });

  it('v26: what was stored of it before is damaged: it is stored whole again, then replaced', () => {
    const whole = 'the person’s newer picture';
    for (const damaged of ['', whole.slice(0, 5), ' '.repeat(Buffer.byteLength(whole))]) {
      const dir = copyBasicPaper();
      const acceptOver = (bytes: string) => {
        const { revisionId } = suggest(dir, bytes);
        put(dir, PLOT, whole);
        return acceptRevisions(dir, PERSON, [revisionId], { replaceChanged: true }).keptFiles![0]!;
      };
      const first = acceptOver('the agent’s picture');
      fs.writeFileSync(findBlob(dir, sha256(whole))!, damaged);
      const kept = acceptOver('another picture');
      expect(read(dir, PLOT)).toBe('another picture');
      for (const { checkpointId } of [first, kept]) {
        expect(readKeptText(dir, checkpointId).bytes.toString()).toBe(whole);
      }
    }
  });

  it('v27: its version cannot be stored: what is wrong and what to do, said once', () => {
    const dir = copyBasicPaper();
    const newer = 'the person’s newer picture';
    const suggestOver = (bytes: string) => {
      const { revisionId } = suggest(dir, bytes);
      put(dir, PLOT, newer);
      return revisionId;
    };
    const first = suggestOver('the agent’s picture');
    const { keptFiles } = acceptRevisions(dir, PERSON, [first], { replaceChanged: true });
    const { checkpointId, documents } = readCurrentState(dir).checkpoints.get(
      keptFiles![0]!.checkpointId,
    )!;
    deleteCheckpoint(dir, PERSON, checkpointId);
    const second = suggestOver('another picture');
    const stored = path.join(dir, 'palimtex/snapshots', documents[0]!.snapshotId, 'manifest.json');
    fs.chmodSync(stored, 0o000);
    const refused = refusal(() => acceptRevisions(dir, PERSON, [second], { replaceChanged: true }));
    fs.chmodSync(stored, 0o644);
    expect(refused.code).toBe('FILE_NOT_KEPT');
    expect(refused.message).toBe(
      `${PLOT} would be replaced by another file, and it could not be kept as an earlier version first: what PalimTeX stored of it before cannot be opened (no permission). Nothing was changed. Make sure that you may open and change the files in palimtex/snapshots, then accept again, or reject the suggestion.`,
    );
    expect(read(dir, PLOT)).toBe(newer);
    // Only its list of files is damaged (KF D152): it is written again.
    fs.writeFileSync(stored, '');
    acceptRevisions(dir, PERSON, [second], { replaceChanged: true });
    expect(read(dir, PLOT)).toBe('another picture');
    expect(readKeptText(dir, listKeptTexts(dir)[0]!.id).bytes.toString()).toBe(newer);
  });

  describe('after an earlier one was accepted (found by the review)', () => {
    const OWN = 'the person’s own picture';
    const paper = () => {
      const dir = copyBasicPaper();
      put(dir, PLOT, OWN);
      return dir;
    };
    /** Asked first, with nothing changed; accepted anyway, what was there is kept. */
    const asksFirst = (dir: string, id: string, there: string, after: string) => {
      put(dir, PLOT, there);
      const kept = listKeptTexts(dir).length;
      expect(refusal(() => acceptRevisions(dir, PERSON, [id])).code).toBe('REPLACED_FILE_CHANGED');
      expect([read(dir, PLOT), statusOf(dir, id)]).toEqual([there, 'pending']);
      expect(listKeptTexts(dir)).toHaveLength(kept);
      const { keptFiles } = acceptRevisions(dir, PERSON, [id], { replaceChanged: true });
      expect(read(dir, PLOT)).toBe(after);
      expect(readKeptText(dir, keptFiles![0]!.checkpointId).bytes.toString()).toBe(there);
    };
    const goesIn = (dir: string, id: string, after: string) => {
      expect(acceptRevisions(dir, PERSON, [id])).not.toHaveProperty('keptFiles');
      expect(read(dir, PLOT)).toBe(after);
    };
    /** A session that draws the picture again and again: a suggestion each time. */
    const drawing = (dir: string) => {
      const { session, stagingDir } = startSession(dir, AGENT, { name: 'Plots' });
      return (bytes: string) => {
        put(stagingDir, PLOT, bytes);
        const step = captureSession(dir, AGENT, session.sessionId, { incremental: true });
        return step.revisions[0]!.revisionId;
      };
    };

    it('v19: the person puts their own back by hand: the next one, made from the first, asks', () => {
      const dir = paper();
      acceptRevisions(dir, PERSON, [suggest(dir, 'first').revisionId]);
      asksFirst(dir, suggest(dir, 'second').revisionId, OWN, 'second');
      // The same with a session that goes on.
      const other = paper();
      const draw = drawing(other);
      const first = draw('first');
      const second = draw('second');
      goesIn(other, first, 'first');
      asksFirst(other, second, OWN, 'second');
    });

    it('v20 (guard): made from the file an accepted one wrote, it goes in without a question', () => {
      const dir = paper();
      goesIn(dir, suggest(dir, 'first').revisionId, 'first');
      goesIn(dir, suggest(dir, 'second').revisionId, 'second');
      const session = paper();
      const draw = drawing(session);
      const ids = ['first', 'second', 'third'].map(draw);
      goesIn(session, ids[0]!, 'first');
      // The one in between is still waiting, and the third is made from it.
      goesIn(session, ids[2]!, 'third');
    });

    it('v21: of three, the first of the agent’s put back, or the person’s own', () => {
      for (const back of ['first', OWN]) {
        const dir = paper();
        const draw = drawing(dir);
        const [first, second, third] = ['first', 'second', 'third'].map(draw);
        goesIn(dir, first!, 'first');
        goesIn(dir, second!, 'second');
        asksFirst(dir, third!, back, 'third');
      }
      // Only the first is in: over that the third goes, over the person’s own it asks.
      const dir = paper();
      const [first, , third] = ['first', 'second', 'third'].map(drawing(dir));
      goesIn(dir, first!, 'first');
      asksFirst(dir, third!, OWN, 'third');
    });

    it('v22 (guard): the earlier one was rejected, or its accept undone: the person’s own was never away', () => {
      const dir = paper();
      const [first, second] = ['first', 'second'].map(drawing(dir));
      rejectRevision(dir, PERSON, first!);
      goesIn(dir, second!, 'second');

      const undone = paper();
      const [one, two] = ['first', 'second'].map(drawing(undone));
      expect(() =>
        acceptRevisions(undone, PERSON, [one!], { failAfterStep: 'assets_copied' }),
      ).toThrowError(SimulatedCrashError);
      expect(recoverIncompleteTransaction(undone).action).toBe('rolled_back');
      expect(read(undone, PLOT)).toBe(OWN);
      goesIn(undone, two!, 'second');
    });

    it('v23: the first was accepted and then taken back: what is there since is asked about', () => {
      const dir = paper();
      const draw = drawing(dir);
      const [first, second] = ['first', 'second'].map(draw);
      goesIn(dir, first!, 'first');
      // As an agent asked to revert it does: the old picture suggested again.
      goesIn(dir, suggest(dir, OWN).revisionId, OWN);
      asksFirst(dir, second!, OWN, 'second');
    });

    it('v25: an earlier one nobody accepted, put in by hand and taken out again: it asks', () => {
      const dir = paper();
      suggest(dir, 'first');
      put(dir, PLOT, 'first');
      const { revisionId } = suggest(dir, 'second', OTHER_AGENT);
      asksFirst(dir, revisionId, OWN, 'second');
    });

    it('v30: the accept of the first is on a line of the history that cannot be read: what is there now is kept first', () => {
      for (const there of [OWN, 'first']) {
        const dir = paper();
        const [first, second] = ['first', 'second'].map(drawing(dir));
        goesIn(dir, first!, 'first');
        const file = ownFile(dir);
        const lines = fs.readFileSync(file, 'utf8').split('\n');
        damageLine(file, lines.findIndex((line) => line.includes('"revision.accepted"')) + 1);
        put(dir, PLOT, there);
        const { keptFiles } = acceptRevisions(dir, PERSON, [second!]);
        expect(read(dir, PLOT)).toBe('second');
        // The file it was made for needs no copy: whatever stood there, this one goes over it.
        expect(keptFiles?.map(({ checkpointId }) => readKeptText(dir, checkpointId).bytes)).toEqual(
          there === OWN ? [Buffer.from(OWN)] : undefined,
        );
      }
    });

    it('v24 (guard): the first suggested again after that, and a second from it, by one session', () => {
      const dir = paper();
      goesIn(dir, suggest(dir, 'first').revisionId, 'first');
      put(dir, PLOT, OWN);
      const [, second] = ['first', 'second'].map(drawing(dir));
      goesIn(dir, second!, 'second');
    });
  });
});

describe("D24: an agent accepts or rejects on the person's instruction, recorded as that", () => {
  const person = { kind: 'human' as const, name: 'alice' };
  const plainAgent = { kind: 'agent' as const, name: 'claude' };
  const words = 'accept the rest directly';
  const delegated = { ...plainAgent, onBehalfOf: 'alice', instruction: words };
  const introRel = 'sections/introduction.tex';

  function suggest(dir: string) {
    const intro = fs.readFileSync(path.join(dir, introRel), 'utf8');
    const replace = (find: string, by: string) => {
      const at = intro.indexOf(find);
      return {
        sourceOps: [makeOp(intro, introRel, at, at + find.length, by, 'replace')],
        explanation: `Say ${by}`,
      };
    };
    return proposeRevisions(dir, plainAgent, {
      batchName: 'Wording',
      revisions: [
        replace('explicit human approval', 'direct human approval'),
        replace('deterministic source preservation', 'exact source preservation'),
      ],
    });
  }
  const refusal = (run: () => unknown) => {
    try {
      run();
    } catch (error) {
      return error instanceof ReviewError ? error.code : String(error);
    }
    return 'done';
  };
  const decisionEvents = (dir: string) =>
    fs
      .readFileSync(ownFile(dir), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; actor: Record<string, unknown> })
      .filter((event) => event.type === 'revision.accepted' || event.type === 'revision.rejected');

  it('original: "accept the rest directly" accepts the batch as an agent on behalf of the person', () => {
    const dir = copyBasicPaper();
    const { batch, revisions } = suggest(dir);
    const result = acceptBatch(dir, delegated, batch.batchId);
    expect(result.acceptedRevisionIds).toEqual(revisions.map((r) => r.revisionId));
    expect(fs.readFileSync(path.join(dir, introRel), 'utf8')).toContain('direct human approval');
    expect(decisionEvents(dir).map((e) => e.actor)).toEqual([
      { kind: 'agent', name: 'claude', onBehalfOf: 'alice', instruction: words },
      { kind: 'agent', name: 'claude', onBehalfOf: 'alice', instruction: words },
    ]);
    const decided = readCurrentState(dir).revisions.get(revisions[0]!.revisionId)!;
    expect(withoutComputer(decided.decision?.actor)).toEqual(delegated);
    expect(describeDecision(decided.decision!)).toBe(
      `accepted by claude on behalf of alice: "${words}"`,
    );
  });

  it('v1: without the quoted instruction, or without the person, nothing is accepted', () => {
    const dir = copyBasicPaper();
    const { batch, revisions } = suggest(dir);
    const before = fs.readFileSync(path.join(dir, introRel), 'utf8');
    const ids = [revisions[0]!.revisionId];
    expect(refusal(() => acceptRevisions(dir, { ...delegated, instruction: '  ' }, ids))).toBe(
      'DELEGATION_INSTRUCTION_REQUIRED',
    );
    expect(
      refusal(() => acceptBatch(dir, { ...plainAgent, instruction: words }, batch.batchId)),
    ).toBe('DELEGATION_PERSON_REQUIRED');
    expect(refusal(() => acceptRevisions(dir, plainAgent, ids))).toBe('HUMAN_APPROVAL_REQUIRED');
    expect(refusal(() => acceptRevisions(dir, { kind: 'system', name: 'palimtex' }, ids))).toBe(
      'HUMAN_APPROVAL_REQUIRED',
    );
    // A person decides for themselves: delegation fields do not go with a human actor.
    expect(refusal(() => acceptRevisions(dir, { ...person, onBehalfOf: 'bob' }, ids))).toBe(
      'INVALID_DELEGATION',
    );
    expect(fs.readFileSync(path.join(dir, introRel), 'utf8')).toBe(before);
    expect(decisionEvents(dir)).toEqual([]);
  });

  it('v2: a project that turned delegated decisions off refuses them, and people still accept', () => {
    const dir = copyBasicPaper();
    const { revisions } = suggest(dir);
    expect(reviewSettings(dir)).toEqual({ delegatedDecisions: 'allowed' });
    updateReviewSettings(dir, { delegatedDecisions: 'off' });
    expect(reviewSettings(dir)).toEqual({ delegatedDecisions: 'off' });
    const ids = [revisions[0]!.revisionId];
    expect(refusal(() => acceptRevisions(dir, delegated, ids))).toBe('DELEGATED_DECISIONS_OFF');
    expect(refusal(() => rejectRevision(dir, delegated, revisions[1]!.revisionId))).toBe(
      'DELEGATED_DECISIONS_OFF',
    );
    expect(acceptRevisions(dir, person, ids).acceptedRevisionIds).toEqual(ids);
    expect(decisionEvents(dir).map((e) => e.actor)).toEqual([person]);
  });

  it('v3: a delegated rejection is recorded as the agent on behalf of the person; a plain agent cannot reject', () => {
    const dir = copyBasicPaper();
    const { revisions } = suggest(dir);
    const [first, second] = revisions.map((r) => r.revisionId);
    expect(refusal(() => rejectRevision(dir, plainAgent, first!))).toBe('HUMAN_APPROVAL_REQUIRED');
    const rejected = rejectRevision(
      dir,
      { ...plainAgent, onBehalfOf: 'alice', instruction: 'drop the first one' },
      first!,
    );
    expect(rejected.status).toBe('rejected');
    expect(describeDecision(rejected.decision!)).toBe(
      'rejected by claude on behalf of alice: "drop the first one"',
    );
    // People reject as before.
    const { decision } = rejectRevision(dir, person, second!, 'Keep it');
    expect(withoutComputer(decision?.actor)).toEqual(person);
    expect(describeDecision(readCurrentState(dir).revisions.get(second!)!.decision!)).toBe(
      'rejected by alice: Keep it',
    );
  });
});

describe('KF-D86 "there should be an apply and resolve and an apply and instruct … the new one will be a new comment basically"', () => {
  const INTRO = 'sections/introduction.tex';
  const person = { kind: 'human' as const, name: 'alice' };
  const agent = { kind: 'agent' as const, name: 'claude' };
  const textOf = (dir: string, rel = INTRO) => fs.readFileSync(path.join(dir, rel), 'utf8');

  /** A comment on `quote`, sent to the agent. */
  function comment(dir: string, quote: string, body = 'Say it more plainly.'): string {
    const from = textOf(dir).indexOf(quote);
    expect(from).toBeGreaterThanOrEqual(0);
    const id = createComment(dir, person, {
      body,
      anchor: { relPath: INTRO, from, to: from + quote.length },
    }).commentId;
    requestAgent(dir, person, { items: [{ commentId: id }] });
    return id;
  }
  /** The agent's suggestion answering `commentIds`: each `find` becomes its `replacement`. */
  function suggest(
    dir: string,
    commentIds: string[],
    edits: Array<[find: string, replacement: string]>,
  ): string {
    const text = textOf(dir);
    const { revisions } = proposeRevisions(dir, agent, {
      batchName: 'Plainer words',
      revisions: [
        {
          commentIds,
          explanation: 'Plainer.',
          sourceOps: edits.map(([find, replacement]) => {
            const at = text.indexOf(find);
            expect(at).toBeGreaterThanOrEqual(0);
            return makeOp(text, INTRO, at, at + find.length, replacement, 'replace');
          }),
        },
      ],
    });
    return revisions[0]!.revisionId;
  }
  /** The paper's words a comment is on now. */
  function wordsOf(dir: string, commentId: string): string {
    const { relPath, from, to } = readCurrentState(dir).comments.get(commentId)!.anchor.current;
    return textOf(dir, relPath).slice(from, to);
  }
  const statusOf = (dir: string, id: string) => readCurrentState(dir).comments.get(id)!.status;

  it('original: accepting and resolving leaves nothing to do on the comment', () => {
    const dir = copyBasicPaper();
    const id = comment(dir, 'requires reconciling');
    const rev = suggest(dir, [id], [['requires reconciling', 'has to reconcile']]);
    const settled = acceptAndSettle(dir, person, [rev]);
    expect(settled).toMatchObject({ acceptedRevisionIds: [rev], resolvedCommentIds: [id] });
    expect(settled.followUp).toBeUndefined();
    expect(textOf(dir)).toContain('has to reconcile direct prose');
    expect(statusOf(dir, id)).toBe('resolved');
    expect(readCurrentState(dir).comments.size).toBe(1);
  });

  it('original: an instruction with it is a new comment on the changed words, for the next send', () => {
    const dir = copyBasicPaper();
    const id = comment(dir, 'separates editorial proposals');
    const rev = suggest(
      dir,
      [id],
      [
        [
          'an architecture that separates editorial proposals from canonical source files',
          'an architecture that keeps suggestions out of canonical source files',
        ],
      ],
    );
    const { followUp, resolvedCommentIds } = acceptAndSettle(dir, person, [rev], {
      instruct: '  Name the files too. ',
    });
    expect(resolvedCommentIds).toEqual([id]);
    expect(followUp).toMatchObject({
      body: 'Name the files too.',
      author: person,
      status: 'open',
      follows: { commentIds: [id], revisionIds: [rev] },
    });
    // Only what changed, in whole words.
    expect(wordsOf(dir, followUp!.commentId)).toBe('keeps suggestions out of');
    expect(readUnsentAgentItems(dir).map((item) => [item.commentId, item.body])).toEqual([
      [followUp!.commentId, 'Name the files too.'],
    ]);
    expect(readCurrentState(dir).comments.get(followUp!.commentId)!.follows).toEqual({
      commentIds: [id],
      revisionIds: [rev],
    });
  });

  it('v1: of suggestions accepted together, the one asked for says where the new comment goes', () => {
    const dir = copyBasicPaper();
    const id = comment(dir, 'Collaborative academic writing');
    const text = textOf(dir);
    const op = (find: string, replacement: string) => {
      const at = text.indexOf(find);
      return makeOp(text, INTRO, at, at + find.length, replacement, 'replace');
    };
    const { revisions } = proposeRevisions(dir, agent, {
      batchName: 'Together',
      revisions: [
        {
          groupId: 'G1',
          commentIds: [id],
          explanation: 'a',
          sourceOps: [op('Collaborative academic writing', 'Writing together')],
        },
        {
          groupId: 'G1',
          commentIds: [id],
          explanation: 'b',
          sourceOps: [
            op('memory overhead', 'memory use'),
            op('editing sessions', 'sessions of editing'),
          ],
        },
      ],
    });
    const [first, second] = revisions.map((r) => r.revisionId) as [string, string];
    const settled = acceptAndSettle(dir, person, [second, first], { instruct: 'Say how much.' });
    expect([...settled.acceptedRevisionIds].sort()).toEqual([first, second]);
    expect(wordsOf(dir, settled.followUp!.commentId)).toBe('use');
    expect(statusOf(dir, id)).toBe('resolved');
  });

  it('v2: a comment another suggestion still answers stays open, and the new one does not contradict it', () => {
    const dir = copyBasicPaper();
    const id = comment(dir, 'requires reconciling direct prose authoring');
    const one = suggest(dir, [id], [['requires reconciling', 'has to reconcile']]);
    const two = suggest(dir, [id], [['prose authoring', 'writing']]);
    const { followUp, resolvedCommentIds } = acceptAndSettle(dir, person, [one], {
      instruct: 'Shorter still.',
    });
    expect(resolvedCommentIds).toEqual([]);
    expect(statusOf(dir, id)).not.toBe('resolved');
    expect(readCurrentState(dir).revisions.get(two)!.status).toBe('pending');
    const overlaps = detectOverlappingComments([...readCurrentState(dir).comments.values()]);
    expect(overlaps.map((c) => [c.kind, c.commentIds])).toEqual([
      ['related_comments', [id, followUp!.commentId]],
    ]);
    // The last one answered: now it is done.
    expect(acceptAndSettle(dir, person, [two]).resolvedCommentIds).toEqual([id]);
  });

  it('v3: words taken out: the new comment is on what the old one was on, else on the sentence they were in', () => {
    const dir = copyBasicPaper();
    const around = comment(dir, 'explicit human approval');
    const cut = suggest(dir, [around], [['explicit human ', '']]);
    const kept = acceptAndSettle(dir, person, [cut], { instruct: 'Whose?' }).followUp!;
    expect(textOf(dir)).toContain('until approval.');
    expect(wordsOf(dir, kept.commentId)).toMatch(/^In this paper, .* until approval\.$/);

    const there = comment(dir, 'a 99.4\\% round-trip fidelity rate');
    const before = suggest(dir, [there], [['lossless ', '']]);
    const on = acceptAndSettle(dir, person, [before], { instruct: 'Of what?' }).followUp!;
    expect(wordsOf(dir, on.commentId)).toBe('a 99.4\\% round-trip fidelity rate');

    const gone = comment(dir, 'under simulated editing sessions ');
    const cutAll = suggest(dir, [gone], [['under simulated editing sessions ', '']]);
    const placed = acceptAndSettle(dir, person, [cutAll], { instruct: 'Say when.' }).followUp!;
    const words = wordsOf(dir, placed.commentId);
    expect(words).toContain('fidelity rate while keeping memory overhead');
    expect(words).toMatch(/^Across all .*\.$/);
  });

  it('v4: a picture exchanged: the new comment is where the paper shows it', () => {
    const dir = copyBasicPaper();
    const png = path.join(dir, '..', `drawn-${Date.now()}.png`);
    fs.writeFileSync(png, PNG_BYTES);
    tempDirs.push(png);
    const exchange = (target: string, commentIds: string[] = []) =>
      proposeRevisions(dir, agent, {
        batchName: 'Redrawn',
        revisions: [
          {
            commentIds,
            explanation: 'Thicker lines.',
            sourceOps: [],
            assetOps: [stageAsset(dir, png, target, 'replace_asset')],
          },
        ],
      }).revisions[0]!.revisionId;

    const alone = acceptAndSettle(dir, person, [exchange('figures/architecture.png')], {
      instruct: 'Larger words.',
    }).followUp!;
    expect(wordsOf(dir, alone.commentId)).toBe(
      '\\includegraphics[width=\\linewidth]{architecture}',
    );
    const onCaption = comment(dir, 'dual-surface review pipeline');
    const answered = acceptAndSettle(
      dir,
      person,
      [exchange('figures/architecture.png', [onCaption])],
      { instruct: 'Larger still.' },
    ).followUp!;
    expect(wordsOf(dir, answered.commentId)).toBe('dual-surface review pipeline');

    // In no file of the paper there is nowhere to put it: said before anything is accepted.
    fs.writeFileSync(path.join(dir, 'figures', 'unused.png'), PNG_BYTES);
    const unused = exchange('figures/unused.png');
    expect(() => acceptAndSettle(dir, person, [unused], { instruct: 'Larger.' })).toThrow(
      /nowhere in the paper/,
    );
    expect(readCurrentState(dir).revisions.get(unused)!.status).toBe('pending');
    expect(acceptAndSettle(dir, person, [unused]).acceptedRevisionIds).toEqual([unused]);
  });

  it('v5: what cannot be accepted, and an empty instruction, change nothing', () => {
    const dir = copyBasicPaper();
    const id = comment(dir, 'requires reconciling');
    const rev = suggest(dir, [id], [['requires reconciling', 'has to reconcile']]);
    const before = textOf(dir);
    expect(() => acceptAndSettle(dir, person, [rev], { instruct: '  ' })).toThrow(ReviewError);
    expect(() => acceptAndSettle(dir, agent, [rev], { instruct: 'Go on.' })).toThrow(ReviewError);
    expect(textOf(dir)).toBe(before);
    fs.writeFileSync(
      path.join(dir, INTRO),
      before.replace('requires reconciling', 'means weighing'),
    );
    expect(() => acceptAndSettle(dir, person, [rev], { instruct: 'Go on.' })).toThrow(/conflict/);
    expect(readCurrentState(dir).comments.size).toBe(1);
    expect(statusOf(dir, id)).not.toBe('resolved');
  });

  it('v6: one already resolved stays so, and a suggestion that answers no comment can be followed', () => {
    const dir = copyBasicPaper();
    const id = comment(dir, 'requires reconciling');
    const rev = suggest(dir, [id], [['requires reconciling', 'has to reconcile']]);
    resolveComment(dir, person, id);
    expect(acceptAndSettle(dir, person, [rev]).resolvedCommentIds).toEqual([]);
    expect(statusOf(dir, id)).toBe('resolved');
    const own = suggest(dir, [], [['In this paper, we present', 'We present']]);
    const { followUp } = acceptAndSettle(dir, person, [own], { instruct: 'Fewer commas.' });
    expect(followUp!.follows).toEqual({ commentIds: [], revisionIds: [own] });
    expect(wordsOf(dir, followUp!.commentId)).toBe('We');
  });

  it('KF-D130 v25: on the words meant, where text came in above them and the same words with it', () => {
    const dir = copyBasicPaper();
    const rel = 'sections/bells.tex';
    const text = 'At six the old bell is rung, and the boats come home.\n';
    const above =
      'The bell was bought at a sale, and the keeper of that time hung it on the north wall himself.\n\n';
    /** A suggestion on the bell that is rung, before a co-author's text came in above it. */
    const suggested = (find: string, replacement: string) => {
      fs.writeFileSync(path.join(dir, rel), text);
      const from = text.indexOf(find);
      const { revisions } = proposeRevisions(dir, agent, {
        revisions: [
          {
            explanation: 'x',
            sourceOps: [makeOp(text, rel, from, from + find.length, replacement, 'replace')],
          },
        ],
      });
      fs.writeFileSync(path.join(dir, rel), above + text);
      return revisions[0]!.revisionId;
    };
    const placeOf = (commentId: string) => {
      const { from, to } = readCurrentState(dir).comments.get(commentId)!.anchor.current;
      return [from, textOf(dir, rel).slice(from, to)];
    };
    const bell = above.length + text.indexOf('bell');

    const turnedDown = suggested('bell', 'gong');
    const { comment: instead } = rejectAndInstruct(dir, person, [turnedDown], {
      instruct: 'Say which one.',
    });
    expect(placeOf(instead.commentId)).toEqual([bell, 'bell']);
    // Accepting looks at the files itself: words only taken out, it is on their sentence.
    const cut = suggested('old ', '');
    const { followUp } = acceptAndSettle(dir, person, [cut], { instruct: 'And its age?' });
    expect(placeOf(followUp!.commentId)).toEqual([
      above.length,
      'At six the bell is rung, and the boats come home.',
    ]);
  });

  it('v7: whatever words change, the new comment is on words the suggestion put in', () => {
    const word = fc.constantFrom('warm', 'boil', 'a', 'stage', '\\emph{dial}', 'one', 'two,');
    const words = fc.array(word, { minLength: 1, maxLength: 6 }).map((list) => list.join(' '));
    const dir = copyBasicPaper();
    const rel = 'sections/kettle.tex';
    fc.assert(
      fc.property(words, words, words, words, (lead, old, next, rest) => {
        fc.pre(old !== next);
        const text = `One before.\n\n${lead} ${old} ${rest}\n\nOne after.\n`;
        fs.writeFileSync(path.join(dir, rel), text);
        const from = 'One before.\n\n'.length + lead.length + 1;
        const { revisions } = proposeRevisions(dir, agent, {
          batchName: 'Words',
          revisions: [
            {
              explanation: 'x',
              sourceOps: [makeOp(text, rel, from, from + old.length, next, 'replace')],
            },
          ],
        });
        const { followUp } = acceptAndSettle(dir, person, [revisions[0]!.revisionId], {
          instruct: 'More.',
        });
        const span = followUp!.anchor.current;
        expect(span.from).toBeGreaterThanOrEqual(from);
        expect(span.to).toBeLessThanOrEqual(from + next.length);
        const on = textOf(dir, rel).slice(span.from, span.to);
        expect(on).toBe(on.trim());
        expect(next).toContain(on);
        expect(on.length).toBeGreaterThan(0);
      }),
      { numRuns: 40 },
    );
  });

  describe('KF-D93 "if I accept all, that means I accept and resolve all"', () => {
    const PLAINER: [string, string] = ['requires reconciling', 'has to reconcile'];
    const accept = (dir: string, ids: string[], keep: string[] = []) =>
      finishAnsweredComments(
        dir,
        person,
        acceptRevisions(dir, person, ids).acceptedRevisionIds,
        new Set(keep),
      );

    it('original: every comment the accepted suggestions answer is resolved, with its thread kept', () => {
      const dir = copyBasicPaper();
      const first = comment(dir, PLAINER[0]);
      const second = comment(dir, 'direct prose');
      const untouched = comment(dir, 'direct');
      const both = [
        suggest(dir, [first], [PLAINER]),
        suggest(dir, [first, second], [['direct prose', 'plain prose']]),
      ];
      expect(accept(dir, both)).toEqual({ finished: [first, second], unanswered: [] });
      expect([first, second, untouched].map((id) => statusOf(dir, id))).toEqual([
        'resolved',
        'resolved',
        'open',
      ]);
      const kinds = readCommentThreads(dir)
        .threads.get(first)!
        .map((entry) => entry.kind);
      expect(kinds).toEqual([
        'comment',
        'sent',
        'proposed',
        'proposed',
        'decided',
        'decided',
        'status',
      ]);
    });

    it('v1: one another suggestion still waits on stays open', () => {
      const dir = copyBasicPaper();
      const id = comment(dir, PLAINER[0]);
      const taken = suggest(dir, [id], [PLAINER]);
      suggest(dir, [id], [['direct prose', 'plain prose']]);
      expect(accept(dir, [taken])).toEqual({ finished: [], unanswered: [] });
      expect(statusOf(dir, id)).not.toBe('resolved');
    });

    it('v2: what the person wrote after the suggestion is not lost: open, sent or not, until it is answered', () => {
      const dir = copyBasicPaper();
      const unsent = comment(dir, PLAINER[0]);
      const sent = comment(dir, 'direct prose');
      const told = comment(dir, 'direct');
      const ids = [
        suggest(dir, [unsent], [PLAINER]),
        suggest(dir, [sent, told], [['direct prose', 'plain prose']]),
      ];
      replyComment(dir, person, unsent, 'And the next sentence.');
      const { replyId } = replyComment(dir, person, sent, 'And the heading.').replies.at(-1)!;
      requestAgent(dir, person, { items: [{ commentId: sent, replyId }] });
      replyComment(dir, person, told, 'Is that plainer?');
      replyComment(dir, agent, told, 'Yes: one word for one thing.');
      expect(accept(dir, ids)).toEqual({ finished: [told], unanswered: [unsent, sent] });
      expect(readUnsentAgentItems(dir).map((item) => [item.commentId, item.body])).toEqual([
        [unsent, 'And the next sentence.'],
      ]);
    });

    it('v3: words from before the suggestion were answered by it', () => {
      const dir = copyBasicPaper();
      const id = comment(dir, PLAINER[0]);
      replyComment(dir, person, id, 'Two words at most.');
      const rev = suggest(dir, [id], [PLAINER]);
      expect(accept(dir, [rev])).toEqual({ finished: [id], unanswered: [] });
    });

    it('v4: a comment going to the agent right now stays open; one resolved already is left alone', () => {
      const dir = copyBasicPaper();
      const going = comment(dir, PLAINER[0]);
      const done = comment(dir, 'direct prose');
      const rev = suggest(dir, [going, done], [PLAINER]);
      resolveComment(dir, person, done);
      expect(accept(dir, [rev], [going])).toEqual({ finished: [], unanswered: [] });
      expect(statusOf(dir, going)).toBe('addressed');
    });
  });

  it('KF-D110 original: rejected with words, the paper stays, and they go into the same comment for the next send', () => {
    const dir = copyBasicPaper();
    const id = comment(dir, 'requires reconciling');
    const rev = suggest(dir, [id], [['requires reconciling', 'has to reconcile']]);
    const before = textOf(dir);
    const { rejectedRevisionIds, comment: told } = rejectAndInstruct(dir, person, [rev], {
      instruct: ' Keep “requires”; shorten the rest. ',
    });
    expect([rejectedRevisionIds, told.commentId]).toEqual([[rev], id]);
    expect(textOf(dir)).toBe(before);
    const state = readCurrentState(dir);
    expect(state.revisions.get(rev)!.status).toBe('rejected');
    expect(state.comments.size).toBe(1);
    expect(state.comments.get(id)!.status).toBe('open');
    expect(readUnsentAgentItems(dir).map((item) => [item.commentId, item.body])).toEqual([
      [id, 'Keep “requires”; shorten the rest.'],
    ]);
    // The agent reads what was turned down, then why.
    expect(
      commentThread(dir, id)!
        .slice(-2)
        .map((entry) => entry.kind),
    ).toEqual(['decided', 'reply']);
  });

  it('KF-D110 v1: a group goes together, with the words once, on the comment they were written on', () => {
    const dir = copyBasicPaper();
    const [one, two] = [comment(dir, 'requires reconciling'), comment(dir, 'memory overhead')];
    const text = textOf(dir);
    const { revisions } = proposeRevisions(dir, agent, {
      batchName: 'Together',
      revisions: [
        ['requires reconciling', 'has to reconcile'],
        ['memory overhead', 'memory use'],
      ].map(([find, replacement]) => ({
        groupId: 'G1',
        commentIds: [one, two],
        explanation: 'Plainer.',
        sourceOps: [
          makeOp(
            text,
            INTRO,
            text.indexOf(find!),
            text.indexOf(find!) + find!.length,
            replacement!,
            'replace',
          ),
        ],
      })),
    });
    const ids = revisions.map((r) => r.revisionId);
    const settled = rejectAndInstruct(dir, person, ids, { instruct: 'No.', commentId: two });
    expect(settled.rejectedRevisionIds).toEqual(ids);
    expect(settled.comment.commentId).toBe(two);
    expect(readUnsentAgentItems(dir).map((item) => item.commentId)).toEqual([two]);
  });

  it('KF-D110 v2: one nobody asked for, or whose comment is closed, leaves a new comment where it would have been', () => {
    const dir = copyBasicPaper();
    const rev = suggest(dir, [], [['requires reconciling', 'has to reconcile']]);
    const { comment: on } = rejectAndInstruct(dir, person, [rev], { instruct: 'Leave this.' });
    expect(wordsOf(dir, on.commentId)).toBe('requires reconciling');
    expect(on).toMatchObject({ status: 'open', follows: { commentIds: [], revisionIds: [rev] } });

    const closed = comment(dir, 'memory overhead');
    const late = suggest(dir, [closed], [['memory overhead', 'memory use']]);
    resolveComment(dir, person, closed);
    const { comment: anew } = rejectAndInstruct(dir, person, [late], { instruct: 'Nor this.' });
    expect(anew.commentId).not.toBe(closed);
    expect(wordsOf(dir, anew.commentId)).toBe('overhead');

    // Words it would have put in are nowhere: the sentence they were for.
    const text = textOf(dir);
    const at = text.indexOf('explicit human approval');
    const { revisions } = proposeRevisions(dir, agent, {
      batchName: 'More',
      revisions: [
        {
          commentIds: [],
          explanation: 'Says whose.',
          sourceOps: [makeOp(text, INTRO, at, at, 'their ', 'insert')],
        },
      ],
    });
    const put = rejectAndInstruct(dir, person, [revisions[0]!.revisionId], { instruct: 'Why?' });
    expect(wordsOf(dir, put.comment.commentId)).toMatch(/^In this paper, .* approval\.$/);
  });

  it('KF-D110 v3: what cannot be done is refused before anything changes', () => {
    const dir = copyBasicPaper();
    const id = comment(dir, 'requires reconciling');
    const one = suggest(dir, [id], [['requires reconciling', 'has to reconcile']]);
    const two = suggest(dir, [id], [['memory overhead', 'memory use']]);
    rejectRevision(dir, person, two);
    const before = readEvents(dir).events.length;
    const refused = (ids: string[], instruct: string, actor: EventActor = person) => {
      try {
        rejectAndInstruct(dir, actor, ids, { instruct });
      } catch (error) {
        return (error as ReviewError).code;
      }
      return undefined;
    };
    expect(refused([one], '  ')).toBe('EMPTY_COMMENT_BODY');
    expect(refused([one, two], 'No.')).toBe('INVALID_REVISION_STATE');
    expect(refused(['REV-099'], 'No.')).toBe('REVISION_NOT_FOUND');
    expect(refused([one], 'No.', agent)).toBeDefined();
    expect(readEvents(dir).events).toHaveLength(before);
    expect(readCurrentState(dir).revisions.get(one)!.status).toBe('pending');
  });
});

describe('KF-D120 "my comments will drift after accepting additions or deletions above my comments"', () => {
  const INTRO = 'sections/introduction.tex';
  const person = { kind: 'human' as const, name: 'alice' };
  const agent = { kind: 'agent' as const, name: 'claude' };
  const textOf = (dir: string) => fs.readFileSync(path.join(dir, INTRO), 'utf8');

  /** A comment on `quote` (its `nth` time in the file). */
  function comment(dir: string, quote: string, nth = 0): string {
    const text = textOf(dir);
    let from = text.indexOf(quote);
    for (let i = 0; i < nth; i += 1) from = text.indexOf(quote, from + 1);
    expect(from).toBeGreaterThanOrEqual(0);
    return createComment(dir, person, {
      body: 'Say it more plainly.',
      anchor: { relPath: INTRO, from, to: from + quote.length },
    }).commentId;
  }
  /** One suggestion of `edits`: `find` becomes `replacement` (put in before it for `insert`). */
  function suggest(
    dir: string,
    edits: Array<[find: string, replacement: string, kind?: 'insert' | 'delete' | 'replace']>,
    commentIds: string[] = [],
  ): string {
    const text = textOf(dir);
    return proposeRevisions(dir, agent, {
      batchName: 'Plainer words',
      revisions: [
        {
          commentIds,
          explanation: 'Plainer.',
          sourceOps: edits.map(([find, replacement, kind = 'replace']) => {
            const at = text.indexOf(find);
            expect(at).toBeGreaterThanOrEqual(0);
            return makeOp(
              text,
              INTRO,
              at,
              kind === 'insert' ? at : at + find.length,
              replacement,
              kind,
            );
          }),
        },
      ],
    }).revisions[0]!.revisionId;
  }
  const current = (dir: string, id: string) =>
    readCurrentState(dir).comments.get(id)!.anchor.current;
  /** The paper's words a comment is on now, as every view marks them. */
  const wordsOf = (dir: string, id: string) => {
    const { from, to } = current(dir, id);
    return textOf(dir).slice(from, to);
  };

  const FIRST = 'Collaborative academic writing';
  const LATER = 'keeping memory overhead below';

  it('original: words added above a comment, then words deleted above it: it stays on its words', () => {
    const dir = copyBasicPaper();
    const id = comment(dir, LATER);
    acceptRevisions(dir, person, [suggest(dir, [[FIRST, 'In every group we asked, ', 'insert']])]);
    expect(textOf(dir)).toContain('In every group we asked, Collaborative');
    expect(wordsOf(dir, id)).toBe(LATER);
    acceptRevisions(dir, person, [
      suggest(dir, [['with deterministic source preservation ', '', 'delete']]),
    ]);
    expect(wordsOf(dir, id)).toBe(LATER);
    const { prefix, suffix, status } = current(dir, id);
    const at = textOf(dir).indexOf(LATER);
    expect(prefix).toBe(textOf(dir).slice(at - 40, at));
    expect(suffix).toBe(textOf(dir).slice(at + LATER.length, at + LATER.length + 40));
    expect(status).toBe('valid');
  });

  it('original: an agent’s comment set as a to-do stays on its words too, untouched otherwise', () => {
    const dir = copyBasicPaper();
    const from = textOf(dir).indexOf(LATER);
    const { commentId } = createComment(dir, agent, {
      body: 'Check this against the measurements.',
      suggestedTodoType: 'verify',
      anchor: { relPath: INTRO, from, to: from + LATER.length },
    });
    makeTodo(dir, person, commentId);
    const before = readCurrentState(dir).comments.get(commentId)!;
    acceptRevisions(dir, person, [suggest(dir, [[FIRST, 'Nowadays, ', 'insert']])]);
    expect(wordsOf(dir, commentId)).toBe(LATER);
    const after = readCurrentState(dir).comments.get(commentId)!;
    // Its text moved; nobody edited or re-anchored it.
    expect({ ...after, anchor: undefined }).toEqual({ ...before, anchor: undefined });
    expect(after.anchor.historical).toEqual(before.anchor.historical);
  });

  it('v1: its own answer accepted, with others left open below: each is on its words', () => {
    const dir = copyBasicPaper();
    const answered = comment(dir, 'requires reconciling direct prose authoring');
    const below = comment(dir, 'explicit human approval');
    const last = comment(dir, LATER);
    acceptRevisions(dir, person, [
      suggest(dir, [['requires reconciling direct', 'means bringing together direct']], [answered]),
    ]);
    expect(wordsOf(dir, answered)).toBe('means bringing together direct prose authoring');
    expect([wordsOf(dir, below), wordsOf(dir, last)]).toEqual(['explicit human approval', LATER]);
  });

  it('v2: a suggestion rewriting a longer stretch around a comment keeps it on what is left of its words', () => {
    const dir = copyBasicPaper();
    const inside = comment(dir, 'editorial proposals');
    const kept = comment(dir, 'canonical source files');
    acceptRevisions(dir, person, [
      suggest(dir, [
        [
          'an architecture that separates editorial proposals from canonical source files until explicit human approval',
          'a design that keeps editorial suggestions apart from canonical source files until a person approves them',
        ],
      ]),
    ]);
    expect(wordsOf(dir, inside)).toBe('editorial suggestions');
    expect(wordsOf(dir, kept)).toBe('canonical source files');
  });

  it('v3: words that are in the file twice: the comment stays on the ones it was made on', () => {
    const dir = copyBasicPaper();
    // "source" is in the first paragraph twice.
    const first = comment(dir, 'source');
    const second = comment(dir, 'source', 1);
    acceptRevisions(dir, person, [
      suggest(dir, [
        [FIRST, 'With a shared source, ', 'insert'],
        ['deterministic ', '', 'delete'],
      ]),
    ]);
    const text = textOf(dir);
    expect(current(dir, first).from).toBe(text.indexOf('source preservation'));
    expect(current(dir, second).from).toBe(text.indexOf('source files'));
  });

  it('v4: its words deleted: it marks nothing, keeps what they were, and finds them if they come back', () => {
    const dir = copyBasicPaper();
    const id = comment(dir, 'under simulated editing sessions');
    const before = textOf(dir);
    acceptRevisions(dir, person, [
      suggest(dir, [['under simulated editing sessions ', '', 'delete']]),
    ]);
    expect(current(dir, id)).toMatchObject({
      status: 'orphaned',
      quote: 'under simulated editing sessions',
    });
    expect(wordsOf(dir, id)).toBe('');
    fs.writeFileSync(path.join(dir, INTRO), before);
    checkRevisionsAgainstDisk(dir);
    expect(wordsOf(dir, id)).toBe('under simulated editing sessions');
  });

  it('v5: a comment moved by hand follows from where it was put, not from where it was made', () => {
    const dir = copyBasicPaper();
    const id = comment(dir, 'explicit human approval');
    const from = textOf(dir).indexOf(LATER);
    reanchorComment(dir, person, id, { relPath: INTRO, from, to: from + LATER.length });
    acceptRevisions(dir, person, [suggest(dir, [[FIRST, 'Nowadays, ', 'insert']])]);
    expect(wordsOf(dir, id)).toBe(LATER);
  });

  it('v6: comments that had already drifted are put back on their words when the files are checked', () => {
    const dir = copyBasicPaper();
    const id = comment(dir, LATER);
    const closed = comment(dir, 'explicit human approval');
    resolveComment(dir, person, closed);
    // As an older version left it: the file changed, the comment's place not.
    fs.writeFileSync(path.join(dir, INTRO), `% An invented note typed at the top.\n${textOf(dir)}`);
    expect(wordsOf(dir, id)).not.toBe(LATER);
    expect(checkRevisionsAgainstDisk(dir).followedCommentIds).toEqual([id]);
    expect(wordsOf(dir, id)).toBe(LATER);
    // Once: nothing more to write the next time.
    const count = readEvents(dir).events.length;
    expect(checkRevisionsAgainstDisk(dir).followedCommentIds).toBeUndefined();
    expect(readEvents(dir).events).toHaveLength(count);
  });

  it('v7: a file read as empty (a synced file not on this computer) changes nothing', () => {
    const dir = copyBasicPaper();
    const id = comment(dir, LATER);
    const waiting = suggest(dir, [[FIRST, 'Writing together']]);
    const before = current(dir, id);
    const count = readEvents(dir).events.length;
    checkRevisionsAgainstDisk(dir, { readText: () => '' });
    expect(readCurrentState(dir).revisions.get(waiting)!.status).toBe('pending');
    expect(current(dir, id)).toEqual(before);
    expect(readEvents(dir).events).toHaveLength(count);
  });

  it('v15: a comment from an early version, whose place was kept without its words, follows them too', () => {
    const dir = copyBasicPaper();
    const text = textOf(dir);
    const from = text.indexOf(LATER);
    const made = createSourceAnchor('ANC-0001', INTRO, text, from, from + LATER.length);
    const { relPath, to, status, confidence } = made.current;
    const place = { relPath, from, to, status, confidence };
    const added = `% An invented note.\n${text}`;
    const followed = followAnchor({ ...made, current: place }, added);
    expect(added.slice(followed.current.from, followed.current.to)).toBe(LATER);
    expect(followed.current.quote).toBe(LATER);
    // Moved by hand back then: which words it was put on is not known, so it is left alone.
    const moved = { ...made, current: { ...place, from: from + 3, to: from + 9 } };
    expect(followAnchor(moved, added)).toBe(moved);
  });

  it('v8: whatever is accepted, a comment whose words the changes leave alone is still on them', () => {
    const paper = copyBasicPaper();
    const words = [...textOf(paper).matchAll(/[a-z]{4,}/g)].map((m) => [
      m.index,
      m.index + m[0].length,
    ]) as Array<[number, number]>;
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.nat(words.length - 1), { minLength: 2, maxLength: 8 }),
        fc.array(fc.constantFrom('', 'plain', 'plain words', 'source'), {
          minLength: 8,
          maxLength: 8,
        }),
        (picked, replacements) => {
          const text = textOf(paper);
          const [mine, ...others] = picked.map((i) => words[i]!);
          const made = createSourceAnchor('ANC-0001', INTRO, text, ...mine!);
          const ops = others.map(([from, to], i) =>
            makeOp(text, INTRO, from, to, replacements[i]!, 'replace'),
          );
          const textAfter = applyOps(text, ops);
          const { current: now } = carryAnchor(made, text, [{ ops, textAfter }]);
          const shift = ops
            .filter((op) => op.to <= mine![0])
            .reduce((sum, op) => sum + op.replacement.length - (op.to - op.from), 0);
          expect([now.from, now.to]).toEqual([mine![0] + shift, mine![1] + shift]);
          expect(textAfter.slice(now.from, now.to)).toBe(text.slice(...mine!));
        },
      ),
    );
  });
});

describe('KF-D159 a long stretch written anew, with comments in it', () => {
  const PERSON: EventActor = { kind: 'human', name: 'alice' };
  const NAMES = 'lantern harbour granite willow copper meadow signal thicket orchard ribbon'.split(
    ' ',
  );
  /** So many invented lines, each with a number of its own; `anew`: every line in other words. */
  const lines = (count: number, anew: boolean) =>
    Array.from({ length: count }, (_, i) => {
      const words = Array.from(
        { length: 12 },
        (_word, k) => NAMES[(i * 7 + k * k * (anew ? 3 : 1) + k * 3) % NAMES.length],
      );
      return `${words.join(' ')} ${i}.\n`;
    }).join('');

  /** Accepts all of `before` written anew as one edit; where each comment is then, and the work. */
  function accept(before: string, after: string, quotes: readonly string[]) {
    const dir = copyBasicPaper();
    const rel = 'sections/results.tex';
    fs.writeFileSync(path.join(dir, rel), before);
    const ids = quotes.map((quote) => {
      const from = before.indexOf(quote);
      expect(from).toBeGreaterThanOrEqual(0);
      const anchor = { relPath: rel, from, to: from + quote.length };
      return createComment(dir, PERSON, { body: 'Why?', anchor }).commentId;
    });
    const { revisions } = proposeRevisions(
      dir,
      { kind: 'agent', name: 'claude' },
      {
        revisions: [
          {
            sourceOps: [makeOp(before, rel, 0, before.length, after, 'replace')],
            explanation: 'Anew',
          },
        ],
      },
    );
    compared.length = 0;
    acceptRevisions(dir, PERSON, [revisions[0]!.revisionId]);
    const { comments } = readCurrentState(dir);
    const on = ids.map((id) => {
      const { from, to } = comments.get(id)!.anchor.current as { from: number; to: number };
      return { from, to, words: after.slice(from, to) };
    });
    return { on, asked: [...compared] };
  }

  it('original: the words are compared once, however many comments are in them', () => {
    const [before, after] = [lines(60, false), lines(60, true)];
    const quotes = [5, 20, 35, 50, 59].map((n) => ` ${n}.`);
    const { on, asked } = accept(before, after, quotes);
    expect(asked).toHaveLength(1);
    expect(on.map(({ words }) => ` ${words.split(' ').at(-1)}`)).toEqual(quotes);
  });

  /** What it took, in words that differ, squared; one comparison to its limit is 16 million. */
  const work = (asked: typeof compared) => asked.reduce((sum, { differ }) => sum + differ ** 2, 0);

  it('v1: more than can be compared while a person waits, with a number of its own in each line: on it', () => {
    const [before, after] = [lines(500, false), lines(500, true)];
    const numbers = [50, 150, 250, 350, 499];
    const { on, asked } = accept(
      before,
      after,
      numbers.map((n) => ` ${n}.`),
    );
    // Nothing is compared for longer than a limit says, whatever the computer.
    expect(asked[0]).toMatchObject({ most: 4000, isGivenUp: true });
    expect(work(asked.slice(1))).toBeLessThan(1_000_000);
    const lineOf = (from: number) => after.slice(0, from).split('\n').length - 1;
    expect(on.map(({ from }) => lineOf(from))).toEqual(numbers);
  });

  describe('past the limit, in prose with nothing of its own in a line (found by the review)', () => {
    /** Invented prose, the same each time: a few words are common and most are rare, as in any. */
    const prose = (seed: number) => {
      const upTo = (n: number) => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor((seed / 2 ** 32) * n);
      };
      const syllable = () => 'bcdfglmnprstv'[upTo(13)]! + 'aeiou'[upTo(5)]!;
      const known = Array.from({ length: 2500 }, () =>
        Array.from({ length: 2 + upTo(3) }, syllable).join(''),
      );
      const word = () => known[Math.floor(2500 ** (upTo(1e6) / 1e6)) - 1]!;
      const line = () => Array.from({ length: 12 }, word);
      return {
        lines: (count: number) => Array.from({ length: count }, line),
        /** So many in a hundred words changed: another word, two or none in the place of each. */
        changed: (text: string[][], share: number) =>
          text.map((words) =>
            words.flatMap((old) => {
              if (upTo(100) >= share) return [old];
              const by = upTo(8);
              return by === 0 ? [] : by === 1 ? [word(), word()] : [word()];
            }),
          ),
      };
    };
    const textOf = (text: string[][]) => text.map((words) => `${words.join(' ')}.\n`).join('');
    const startOf = (text: string[][], line: number) => textOf(text.slice(0, line)).length;
    const HEAD = 'What stands before it.\n';

    /** `old` replaced by `anew`, and comments carried through that as one accept carries them. */
    function through(old: string[][], anew: string[][], limit = placingWork()) {
      const [was, is] = [textOf(old), textOf(anew)];
      const before = `${HEAD}${was}What stands after it.\n`;
      const op = makeOp(before, 'a.tex', HEAD.length, HEAD.length + was.length, is, 'replace');
      const step = { ops: [op], textAfter: applyOps(before, [op]) };
      return (from: number, to: number) => {
        const anchor = createSourceAnchor('ANC-0001', 'a.tex', before, from, to);
        const { current } = carryAnchor(anchor, before, [step], limit);
        const words = step.textAfter.slice(current.from, current.to);
        return { ...current, words, was: before.slice(from, to) };
      };
    }
    type Placed = ReturnType<ReturnType<typeof through>>;
    /** Shown as one whose words are gone: it marks nothing, and says what they were. */
    const isGone = ({ status, words, quote, was }: Placed) =>
      status === 'orphaned' && words === '' && quote === was;

    /** Comments on the first words of every fifth line: how many are how far off, and gone. */
    function everyFifth(old: string[][], anew: string[][], limit = placingWork()) {
      const starts = anew.map((_, line) => HEAD.length + startOf(anew, line));
      const carry = through(old, anew, limit);
      const found = { onItsLine: 0, besideIt: 0, elsewhere: 0, gone: 0 };
      for (let line = 3; line < old.length; line += 5) {
        const from = HEAD.length + startOf(old, line);
        const placed = carry(from, from + old[line]!.slice(0, 5).join(' ').length);
        if (isGone(placed)) {
          found.gone += 1;
          continue;
        }
        expect(placed).toMatchObject({ status: 'valid' });
        const off = Math.abs(starts.filter((at) => at <= placed.from!).length - 1 - line);
        found[off === 0 ? 'onItsLine' : off === 1 ? 'besideIt' : 'elsewhere'] += 1;
      }
      return found;
    }

    it('v3: 400 lines with 60 or 80 of 100 words changed: on their line but for a few, and none elsewhere', () => {
      for (const [seed, share] of [
        [41, 60],
        [41, 80],
        [7, 80],
      ] as const) {
        const { lines: some, changed } = prose(seed);
        const old = some(400);
        compared.length = 0;
        const { onItsLine, elsewhere, gone } = everyFifth(old, changed(old, share));
        expect(compared[0]).toMatchObject({ most: 4000, isGivenUp: true });
        // Placing all eighty costs less than a third of what was given up.
        expect(work(compared.slice(1))).toBeLessThan(5_000_000);
        expect([share, elsewhere]).toEqual([share, 0]);
        // Over many such papers about one in eighty; here 3 at most.
        expect(gone).toBeLessThanOrEqual(3);
        expect(onItsLine).toBeGreaterThanOrEqual(76);
      }
    });

    it('v4: other words altogether, or a block of them: gone, and never put on what stands there now', () => {
      const { lines: some, changed } = prose(41);
      const old = some(400);
      const { gone, elsewhere } = everyFifth(old, some(400));
      expect([gone, elsewhere]).toEqual([80, 0]);
      // Lines 200 to 239 are written anew, the others changed: those in the middle of them.
      const anew = changed(old, 60);
      anew.splice(200, 40, ...some(40));
      const carry = through(old, anew);
      for (const line of [210, 215, 220, 225, 229]) {
        const from = HEAD.length + startOf(old, line);
        expect([line, isGone(carry(from, from + 30))]).toEqual([line, true]);
      }
    });

    it('v8: its own words kept with all around them new: on them, and as sure as before', () => {
      const { lines: some } = prose(41);
      const [old, anew] = [some(400), some(400)];
      anew[180]!.splice(3, 6, ...old[200]!.slice(3, 9));
      const before = startOf(old, 200) + old[200]!.slice(0, 3).join(' ').length + 1;
      const from = HEAD.length + before;
      const { status, confidence, words, was } = through(old, anew)(from, from + 35);
      expect([status, confidence, words]).toEqual(['valid', 1, was]);
    });

    it('v5: halves that changed places: on its own words, wherever they are', () => {
      const old = prose(41).lines(400);
      const carry = through(old, [...old.slice(200), ...old.slice(0, 200)]);
      for (const line of [60, 130, 210, 270, 330]) {
        const from = HEAD.length + startOf(old, line);
        const { words, was } = carry(from, from + 25);
        expect(words).toBe(was);
      }
    });

    it('v6: on more than a line, from before the edit, up to its end, and on all of it', () => {
      const { lines: some, changed } = prose(41);
      const old = some(400);
      const anew = changed(old, 70);
      const carry = through(old, anew);
      const at = (text: string[][], line: number) => HEAD.length + startOf(text, line);
      for (const [first, end] of [
        [100, 103],
        [100, 250],
        [0, 12],
        [390, 400],
        [0, 400],
      ] as const) {
        const { from, to, status } = carry(at(old, first), at(old, end) - 1);
        expect([first, end, status]).toEqual([first, end, 'valid']);
        // Within the line it began and ended in.
        expect(from).toBeGreaterThanOrEqual(at(anew, Math.max(0, first - 1)));
        expect(from).toBeLessThan(at(anew, first + 1));
        expect(to).toBeGreaterThan(at(anew, end - 1));
        expect(to).toBeLessThan(at(anew, Math.min(400, end + 1)) + 1);
      }
      const { from, words } = carry(5, at(old, 4) - 1);
      expect(from).toBe(5);
      expect(words.startsWith('stands before it.')).toBe(true);
      expect(words.length).toBeLessThan(at(anew, 5));
    });

    it('v7: the work for all comments of an accept has an end: past it they are gone, not elsewhere', () => {
      const { lines: some, changed } = prose(41);
      const old = some(400);
      const anew = changed(old, 80);
      const limit = { left: 300_000 };
      const { gone, elsewhere, onItsLine } = everyFifth(old, anew, limit);
      expect(limit.left).toBeGreaterThanOrEqual(0);
      expect(elsewhere).toBe(0);
      expect(gone).toBeGreaterThan(5);
      expect(onItsLine).toBeGreaterThan(5);
      expect(placingWork()).toEqual({ left: 16_000_000 });
    });
  });

  it('v2: up to that, every comment is where comparing it alone and to the end puts it', () => {
    const word = fc.constantFrom(...NAMES.slice(0, 5), 'a', 'the', '\n', '\\cite{one}', '7');
    const texts = fc.array(word, { minLength: 4, maxLength: 60 }).map((words) => words.join(' '));
    fc.assert(
      fc.property(
        texts,
        texts,
        fc.nat(),
        fc.integer({ min: 1, max: 30 }),
        (old, anew, at, long) => {
          const before = `Before it. ${old} After it.`;
          const from = at % (before.length - 1);
          const to = Math.min(before.length, from + long);
          const op = makeOp(before, 'a.tex', 11, 11 + old.length, anew, 'replace');
          const anchor = createSourceAnchor('ANC-0001', 'a.tex', before, from, to);
          const step = { ops: [op], textAfter: applyOps(before, [op]) };
          // Each stretch that differs as an edit of its own: in those no word is the same.
          const alone: SourceOp[] = [];
          let now = op.from;
          for (const { added, removed, value } of diffWordsWithSpace(old, anew)) {
            const end = added ? now : now + value.length;
            if (added || removed) {
              const last = alone.at(-1)?.to === now ? alone.pop() : undefined;
              const put = (last?.replacement ?? '') + (added ? value : '');
              alone.push(makeOp(before, 'a.tex', last?.from ?? now, end, put, 'replace'));
            }
            now = end;
          }
          const isIn = op.from < to && op.to > from;
          const slow = { ops: isIn ? alone : [op], textAfter: step.textAfter };
          expect(carryAnchor(anchor, before, [step])).toEqual(carryAnchor(anchor, before, [slow]));
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe('KF-D121 "at some point I’m unable to approve any comments at all"', () => {
  const INTRO = 'sections/introduction.tex';
  const person = { kind: 'human' as const, name: 'alice' };
  const agent = { kind: 'agent' as const, name: 'claude' };
  const textOf = (dir: string) => fs.readFileSync(path.join(dir, INTRO), 'utf8');
  const EDITS: Array<[string, string]> = [
    ['Collaborative academic writing', 'Writing together'],
    ['separates editorial proposals', 'keeps suggestions apart'],
    ['simulated editing sessions', 'simulated edits'],
  ];
  const opFor = (dir: string, [find, replacement]: [string, string]) => {
    const at = textOf(dir).indexOf(find);
    return makeOp(textOf(dir), INTRO, at, at + find.length, replacement, 'replace');
  };
  /** Three suggestions the agent wants accepted together. */
  function group(dir: string): [string, string, string] {
    return proposeRevisions(dir, agent, {
      batchName: 'One idea',
      revisions: EDITS.map((edit) => ({
        groupId: 'one-idea',
        explanation: 'Belongs together.',
        sourceOps: [opFor(dir, edit)],
      })),
    }).revisions.map((r) => r.revisionId) as [string, string, string];
  }
  const statusOf = (dir: string, id: string) => readCurrentState(dir).revisions.get(id)!.status;

  it('original: one of a group edited by the person: the rest can still be accepted, and the edit too', () => {
    const dir = copyBasicPaper();
    const [first, second, third] = group(dir);
    const [mine] = supersedeRevisions(dir, person, [second], {
      batchName: 'My edits',
      origin: 'manual_suggesting',
      revisions: [
        {
          explanation: 'My words',
          sourceOps: [opFor(dir, [EDITS[1]![0], 'holds suggestions apart'])],
        },
      ],
    }).revisions;
    const state = readCurrentState(dir);
    expect(revisionsToAccept(state, [first]).map((r) => r.revisionId)).toEqual([first, third]);
    expect(acceptRevisions(dir, person, [first]).acceptedRevisionIds).toEqual([first, third]);
    expect(statusOf(dir, mine!.revisionId)).toBe('pending');
    acceptRevisions(dir, person, [mine!.revisionId]);
    expect(textOf(dir)).toContain('Writing together');
    expect(textOf(dir)).toContain('holds suggestions apart');
    expect(textOf(dir)).toContain('simulated edits');
  });

  it('v1: one of a group rejected: the rest can still be accepted', () => {
    const dir = copyBasicPaper();
    const [first, second, third] = group(dir);
    rejectRevision(dir, person, second);
    expect(acceptRevisions(dir, person, [third]).acceptedRevisionIds).toEqual([first, third]);
    expect(textOf(dir)).toContain(EDITS[1]![0]);
  });

  it('v2 (guard): one of a group that no longer fits still holds the rest back, and says so', () => {
    const dir = copyBasicPaper();
    const [first, second] = group(dir);
    fs.writeFileSync(path.join(dir, INTRO), textOf(dir).replace(EDITS[1]![0], 'keeps edits away'));
    expect(() => acceptRevisions(dir, person, [first])).toThrow(`${second} is conflicting`);
    expect(statusOf(dir, first)).toBe('pending');
  });

  it('v3 (guard): a suggestion decided already still cannot be accepted by its own name', () => {
    const dir = copyBasicPaper();
    const [first, second] = group(dir);
    rejectRevision(dir, person, second);
    expect(() => acceptRevisions(dir, person, [second])).toThrow(
      `${second} was already rejected, so it cannot be accepted. Nothing was changed.`,
    );
    expect(statusOf(dir, first)).toBe('pending');
  });

  it('v5: one of a group typed into the paper by hand and closed: the rest can still be accepted', () => {
    const dir = copyBasicPaper();
    const [first, second, third] = group(dir);
    fs.writeFileSync(path.join(dir, INTRO), textOf(dir).replace(...EDITS[1]!));
    checkRevisionsAgainstDisk(dir);
    closeAppliedRevision(dir, person, second);
    expect(statusOf(dir, second)).toBe('closed_as_applied');
    expect(acceptRevisions(dir, person, [first]).acceptedRevisionIds).toEqual([first, third]);
  });

  it('v6: what only the replaced one was built on is not accepted along with the rest', () => {
    const dir = copyBasicPaper();
    const [base] = proposeRevisions(dir, agent, {
      batchName: 'Another idea',
      revisions: [{ explanation: 'Apart.', sourceOps: [opFor(dir, EDITS[2]!)] }],
    }).revisions;
    const [first, second] = proposeRevisions(dir, agent, {
      batchName: 'One idea',
      revisions: EDITS.slice(0, 2).map((edit, i) => ({
        groupId: 'one-idea',
        explanation: 'Belongs together.',
        dependsOnRevisionIds: i === 1 ? [base!.revisionId] : [],
        sourceOps: [opFor(dir, edit)],
      })),
    }).revisions.map((r) => r.revisionId) as [string, string];
    rejectRevision(dir, person, second);
    expect(acceptRevisions(dir, person, [first]).acceptedRevisionIds).toEqual([first]);
    expect(statusOf(dir, base!.revisionId)).toBe('pending');
  });
});
