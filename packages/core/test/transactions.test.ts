import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ReviewError,
  SimulatedCrashError,
  TransactionError,
  acceptBatch,
  acceptRevisions,
  checkUnsavedBuffers,
  createComment,
  describeDecision,
  initProject,
  makeOp,
  proposeRevisions,
  readCurrentState,
  recoverIncompleteTransaction,
  referenceExistingAsset,
  rejectRevision,
  reviewSettings,
  sha256,
  stageAsset,
  updateReviewSettings,
} from '@palimtex/core';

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

    // Accepting only REV-002 must automatically commit the entire group (REV-001 + REV-002)
    const res = acceptRevisions(dir, human, [proposed.revisions[1]!.revisionId]);
    expect(res.acceptedRevisionIds).toEqual(['REV-001', 'REV-002']);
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
      .readFileSync(path.join(dir, 'palimtex', 'history', 'events.jsonl'), 'utf8')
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
    expect(decided.decision?.actor).toEqual(delegated);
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
    expect(rejectRevision(dir, person, second!, 'Keep it').decision?.actor).toEqual(person);
    expect(describeDecision(readCurrentState(dir).revisions.get(second!)!.decision!)).toBe(
      'rejected by alice: Keep it',
    );
  });
});
