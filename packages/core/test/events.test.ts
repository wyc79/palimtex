import { execFileSync, spawn } from 'node:child_process';
import nodeFs, * as fs from 'node:fs';
import nodeOs, * as os from 'node:os';
import * as path from 'node:path';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LockError,
  MACHINE_DIR_ENV,
  type EventActor,
  type HistoryMode,
  type PalimtexEvent,
  canonicalJson,
  createComment,
  initProject,
  nextId,
  pdfBuildStreamKey,
  projectState,
  readEvents,
  thisProgram,
  transact,
  verifyChain,
  verifyProject,
} from '@palimtex/core';
import { mendHistoryFile, putAsideFromHistory } from '../src/events/history-files.js';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const CORE_DIST = pathToFileURL(fileURLToPath(new URL('../dist/index.js', import.meta.url))).href;
const TSC_BIN = createRequire(import.meta.url).resolve('typescript/bin/tsc');

const tempDirs: string[] = [];

function makeTempProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-evt-'));
  tempDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'main.tex'), '\\documentclass{article}\n');
  initProject(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('event log, locking, and state projector', () => {
  it('serializes canonical JSON deterministically regardless of key order', () => {
    expect(canonicalJson({ b: 1, a: { d: 4, c: 3 }, u: undefined })).toBe(
      canonicalJson({ a: { c: 3, d: 4 }, b: 1 }),
    );
  });

  it('appends events, verifies hash chain, and projects round state', () => {
    const root = makeTempProject();
    const actor = { kind: 'human' as const, name: 'alice' };

    const batch1 = transact(root, actor, (state) => {
      const roundId = nextId(state, 'round');
      expect(roundId).toBe('R001');
      expect(nextId(state, 'comment')).toBe('C001');
      expect(nextId(state, 'revision')).toBe('REV-001');
      expect(nextId(state, 'batch')).toBe('BATCH-001');
      expect(nextId(state, 'anchor')).toBe('ANC-0001');
      expect(nextId(state, 'session')).toBe('SES-001');
      return [
        { type: 'project.initialized', payload: { rootTex: 'main.tex' } },
        { type: 'round.started', payload: { roundId, name: 'Initial review' } },
      ];
    });
    expect(batch1).toHaveLength(2);
    expect(batch1[0]?.seq).toBe(1);
    expect(batch1[0]?.eventId).toBe('EVT-000001');
    expect(batch1[1]?.seq).toBe(2);

    transact(root, actor, (state) => [
      { type: 'round.completed', payload: { roundId: state.activeRoundId, gitCommit: 'abc123' } },
      // Forward-compat unknown event type should be ignored cleanly by projector.
      { type: 'future.custom_event', payload: { x: 1 } },
    ]);

    const { events, truncatedTail } = readEvents(root);
    expect(truncatedTail).toBe(false);
    expect(events).toHaveLength(4);
    expect(verifyChain(events)).toEqual({ ok: true });

    const state = projectState(events);
    expect(state.initialized).toBe(true);
    expect(state.rootTex).toBe('main.tex');
    expect(state.activeRoundId).toBeUndefined();
    expect(state.rounds.get('R001')).toMatchObject({
      roundId: 'R001',
      status: 'completed',
      gitCommit: 'abc123',
    });

    // Tamper detection
    const tampered = events.map((e, idx) =>
      idx === 1 ? { ...e, payload: { ...e.payload, name: 'tampered' } } : e,
    );
    expect(verifyChain(tampered)).toEqual({ ok: false, badSeq: 2 });
  });

  it('replays schema-1 events with empty version-aware history state', () => {
    const legacyEvents: PalimtexEvent[] = [
      {
        schemaVersion: 1,
        seq: 1,
        eventId: 'EVT-000001',
        type: 'project.initialized',
        at: '2025-01-01T00:00:00.000Z',
        actor: { kind: 'system', name: 'legacy' },
        payload: { rootTex: 'legacy.tex' },
        prevHash: '',
        hash: 'legacy-1',
      },
      {
        schemaVersion: 1,
        seq: 2,
        eventId: 'EVT-000002',
        type: 'round.started',
        at: '2025-01-01T00:01:00.000Z',
        actor: { kind: 'human', name: 'alice' },
        payload: { roundId: 'R001', name: 'Legacy round' },
        prevHash: 'legacy-1',
        hash: 'legacy-2',
      },
    ];

    const state = projectState(legacyEvents);
    expect(state.rootTex).toBe('legacy.tex');
    expect(state.rounds.get('R001')).toMatchObject({ status: 'active', name: 'Legacy round' });
    expect(state.pdfBuilds.size).toBe(0);
    expect(state.pdfBuildReservations.size).toBe(0);
    expect(state.pdfBuildStreams.size).toBe(0);
    expect(state.counters.build).toBe(0);
  });

  it('projects reserved, published, and aborted PDF builds into independent latest streams', () => {
    const root = makeTempProject();
    const actor = { kind: 'system' as const, name: 'builder' };
    const at = '2026-11-30T20:00:00.000Z';
    const publish = (
      rootTex: string,
      buildType: 'canonical' | 'proposed' | 'redline',
      abort = false,
    ) =>
      transact(root, actor, (state) => {
        const buildId = nextId(state, 'build');
        const streamKey = pdfBuildStreamKey(rootTex, buildType);
        const reservation = {
          buildId,
          projectId: '00000000-0000-4000-8000-000000000001',
          rootTex,
          buildType,
          streamKey,
          reservedAt: at,
        };
        if (abort) {
          return [
            { type: 'pdf.build_reserved', payload: { reservation }, at },
            {
              type: 'pdf.build_publication_aborted',
              payload: { buildId, reason: 'simulated failure' },
              at,
            },
          ];
        }
        const build = {
          ...reservation,
          compiledAt: at,
          publishedAt: at,
          sourceSnapshotId: `SRC-${'a'.repeat(64)}`,
          sourceStateHash: 'b'.repeat(64),
          pdfSha256: 'c'.repeat(64),
          synctexSha256: 'd'.repeat(64),
          artifacts: {
            pdfRelPath: `palimtex/build/archive/2026-11-30/${buildId}/manuscript.pdf`,
            synctexRelPath: `palimtex/build/archive/2026-11-30/${buildId}/manuscript.synctex.gz`,
            manifestRelPath: `palimtex/build/archive/2026-11-30/${buildId}/manifest.json`,
          },
          artifactLifecycle: 'retained' as const,
          pinned: false,
        };
        return [
          { type: 'pdf.build_reserved', payload: { reservation }, at },
          { type: 'pdf.build_published', payload: { build }, at },
        ];
      });

    const canonical = publish('main.tex', 'canonical');
    const aborted = publish('main.tex', 'proposed', true);
    const proposed = publish('main.tex', 'proposed');
    const supplement = publish('supplement.tex', 'canonical');
    expect(canonical[0]?.payload.reservation).toMatchObject({ buildId: 'BLD-000001' });
    expect(aborted[0]?.payload.reservation).toMatchObject({ buildId: 'BLD-000002' });
    expect(proposed[0]?.payload.reservation).toMatchObject({ buildId: 'BLD-000003' });
    expect(supplement[0]?.payload.reservation).toMatchObject({ buildId: 'BLD-000004' });

    const state = projectState(readEvents(root).events);
    expect(state.counters.build).toBe(4);
    expect(state.pdfBuilds.size).toBe(3);
    expect(state.pdfBuildReservations.get('BLD-000002')).toMatchObject({
      status: 'aborted',
      abortReason: 'simulated failure',
    });
    expect(state.pdfBuildStreams.get(pdfBuildStreamKey('main.tex', 'canonical'))).toMatchObject({
      latestBuildId: 'BLD-000001',
    });
    expect(state.pdfBuildStreams.get(pdfBuildStreamKey('main.tex', 'proposed'))).toMatchObject({
      latestBuildId: 'BLD-000003',
    });
    expect(
      state.pdfBuildStreams.get(pdfBuildStreamKey('supplement.tex', 'canonical')),
    ).toMatchObject({ latestBuildId: 'BLD-000004' });
    expect(state.pdfBuilds.get('BLD-000001')).toMatchObject({
      rootTex: 'main.tex',
      buildType: 'canonical',
      pinned: false,
      artifactLifecycle: 'retained',
    });
  });

  it('does not downgrade a terminal build reservation when per-user streams merge out of order', () => {
    const root = makeTempProject();
    const configPath = path.join(root, 'palimtex', 'config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(
      configPath,
      `${JSON.stringify({ ...config, historyMode: 'per-user' }, null, 2)}\n`,
    );
    const at = '2026-11-30T20:00:00.000Z';
    const buildId = 'BLD-000001';
    const streamKey = pdfBuildStreamKey('main.tex', 'canonical');
    const reservation = {
      buildId,
      projectId: '00000000-0000-4000-8000-000000000001',
      rootTex: 'main.tex',
      buildType: 'canonical' as const,
      streamKey,
      reservedAt: at,
    };
    const build = {
      ...reservation,
      compiledAt: at,
      publishedAt: at,
      sourceSnapshotId: `SRC-${'a'.repeat(64)}`,
      sourceStateHash: 'b'.repeat(64),
      pdfSha256: 'c'.repeat(64),
      artifacts: {
        pdfRelPath: `palimtex/build/archive/2026-11-30/${buildId}/manuscript.pdf`,
        manifestRelPath: `palimtex/build/archive/2026-11-30/${buildId}/manifest.json`,
      },
      artifactLifecycle: 'retained' as const,
      pinned: false,
    };

    transact(root, { kind: 'human', name: 'z' }, () => [
      { type: 'pdf.build_reserved', payload: { reservation }, at },
    ]);
    transact(root, { kind: 'agent', name: 'a' }, () => [
      { type: 'pdf.build_published', payload: { build }, at },
    ]);

    const events = readEvents(root).events;
    expect(events.map((event) => event.type)).toEqual([
      'pdf.build_published',
      'pdf.build_reserved',
    ]);
    expect(projectState(events).pdfBuildReservations.get(buildId)?.status).toBe('published');
  });

  it('tolerates a truncated final line without newline and rejects mid-file corruption', () => {
    const root = makeTempProject();
    const actor = { kind: 'system' as const, name: 'test' };
    transact(root, actor, () => [
      { type: 'project.initialized', payload: { rootTex: 'main.tex' } },
    ]);

    const eventsPath = path.join(root, 'palimtex', 'history', 'events.jsonl');
    fs.appendFileSync(eventsPath, '{"schemaVersion":1,"seq":2,"trun');

    const res = readEvents(root);
    expect(res.truncatedTail).toBe(true);
    expect(res.events).toHaveLength(1);

    // Mid-file corrupt line (terminated with newline) must throw.
    fs.appendFileSync(eventsPath, 'cated\n');
    expect(() => readEvents(root)).toThrow();
  });

  it('recovers stale lock left by dead pid and fails with LockError when held by live pid', () => {
    const root = makeTempProject();
    const lockPath = path.join(root, 'palimtex', 'state', 'events.lock');

    // Fake dead pid
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, at: new Date().toISOString() }));
    const created = transact(root, { kind: 'system', name: 'test' }, () => [
      { type: 'project.initialized', payload: { rootTex: 'main.tex' } },
    ]);
    expect(created).toHaveLength(1);

    // Live pid (current process) holding lock -> LockError after short timeout
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, at: '2000-01-01T00:00:00.000Z' }),
    );
    expect(() =>
      transact(
        root,
        { kind: 'system', name: 'test' },
        () => [{ type: 'round.started', payload: { roundId: 'R001' } }],
        { timeoutMs: 80, staleMs: 1 },
      ),
    ).toThrowError(LockError);
    fs.unlinkSync(lockPath);
  });

  it('maintains contiguous seq and valid hash chain across 4 concurrent worker processes', async () => {
    execFileSync(process.execPath, [TSC_BIN, '-b', 'packages/core'], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
    });

    const root = makeTempProject();
    const workerPath = path.join(root, 'worker.mjs');
    fs.writeFileSync(
      workerPath,
      [
        `import { transact } from ${JSON.stringify(CORE_DIST)};`,
        'const [root, workerId, countStr] = process.argv.slice(2);',
        'const count = Number(countStr);',
        'for (let i = 0; i < count; i++) {',
        '  transact(root, { kind: "agent", name: workerId }, (state) => [{',
        '    type: "round.started",',
        '    payload: { roundId: `R${String(state.counters.round + 1).padStart(3, "0")}`, workerId, i },',
        '  }]);',
        '}',
      ].join('\n'),
    );

    const runWorker = (id: string) =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, [workerPath, root, id, '25'], {
          stdio: 'pipe',
        });
        let stderr = '';
        child.stderr.on('data', (chunk) => {
          stderr += String(chunk);
        });
        child.on('exit', (code) => {
          if (code === 0) resolve();
          else reject(new Error(`Worker ${id} exited with ${code}: ${stderr}`));
        });
      });

    await Promise.all([runWorker('w1'), runWorker('w2'), runWorker('w3'), runWorker('w4')]);

    const { events, truncatedTail } = readEvents(root);
    expect(truncatedTail).toBe(false);
    expect(events).toHaveLength(100);
    expect(events.map((e) => e.seq)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
    expect(verifyChain(events)).toEqual({ ok: true });
  }, 15_000);

  it('replays 2,000 events in under 50 ms', () => {
    const root = makeTempProject();
    const actor = { kind: 'system' as const, name: 'bench' };
    transact(root, actor, () => {
      const drafts = [];
      for (let i = 0; i < 2000; i++) {
        drafts.push({
          type: i % 2 === 0 ? 'round.started' : 'round.completed',
          payload: { roundId: `R${String(Math.floor(i / 2) + 1).padStart(3, '0')}` },
        });
      }
      return drafts;
    });

    const { events } = readEvents(root);
    expect(events).toHaveLength(2000);

    // Warmup + timed replay
    projectState(events);
    const t0 = performance.now();
    const state = projectState(events);
    const elapsed = performance.now() - t0;

    expect(state.rounds.size).toBe(1000);
    expect(elapsed).toBeLessThan(50);
  });

  it('writes conflict-free per-user streams + Markdown diff logs and deduplicates cloud-sync copies', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-peruser-'));
    tempDirs.push(dir);
    fs.writeFileSync(
      path.join(dir, 'main.tex'),
      '\\documentclass{article}\n\\begin{document}\nFirst sentence here. Second sentence here.\n\\end{document}\n',
      'utf8',
    );
    initProject(dir, { historyMode: 'per-user' });

    const text = fs.readFileSync(path.join(dir, 'main.tex'), 'utf8');
    const cAlice = createComment(
      dir,
      { kind: 'human', name: 'Alice' },
      {
        body: 'Clarify first sentence.',
        anchor: {
          relPath: 'main.tex',
          from: text.indexOf('First'),
          to: text.indexOf('First') + 'First sentence'.length,
        },
      },
    );
    const cBob = createComment(
      dir,
      { kind: 'human', name: 'Bob' },
      {
        body: 'Expand second sentence.',
        anchor: {
          relPath: 'main.tex',
          from: text.indexOf('Second'),
          to: text.indexOf('Second') + 'Second sentence'.length,
        },
      },
    );

    expect(cAlice.commentId).toMatch(/^C-alice-/);
    expect(cBob.commentId).toMatch(/^C-bob-/);

    const aliceJsonl = path.join(dir, 'palimtex', 'history', 'users', 'human-alice.jsonl');
    const aliceDiff = path.join(dir, 'palimtex', 'history', 'users', 'human-alice.diff.md');
    const bobJsonl = path.join(dir, 'palimtex', 'history', 'users', 'human-bob.jsonl');
    expect(fs.existsSync(aliceJsonl)).toBe(true);
    expect(fs.existsSync(bobJsonl)).toBe(true);
    expect(fs.existsSync(aliceDiff)).toBe(true);
    expect(fs.readFileSync(aliceDiff, 'utf8')).toContain('Clarify first sentence.');

    // Simulate a Google Drive / Box conflict copy of Alice's stream file
    fs.copyFileSync(
      aliceJsonl,
      path.join(dir, 'palimtex', 'history', 'users', 'human-alice (1).jsonl'),
    );

    const { events, truncatedTail } = readEvents(dir);
    expect(truncatedTail).toBe(false);
    expect(events).toHaveLength(2);
    expect(verifyChain(events)).toEqual({ ok: true });
    const projected = projectState(events);
    expect(projected.comments.size).toBe(2);
  });
});

describe('the order of a history kept in several files, when a clock was wrong', () => {
  const START = Date.parse('2026-06-01T10:00:00.000Z');
  const MINUTE = 60_000;
  const YEAR = 365 * 24 * 60 * MINUTE;
  const person = (name: string): EventActor => ({ kind: 'human', name });
  const [ann, ben, cara] = ['ann', 'ben', 'cara'].map(person) as [
    EventActor,
    EventActor,
    EventActor,
  ];

  /** An entry written when the writer's clock says `clock` minutes past ten. */
  function writes(root: string, clock: number, actor: EventActor) {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(START + clock * MINUTE);
    const put = (type: string, payload: Record<string, unknown>) =>
      void transact(root, actor, () => [{ type, payload }], { historyMode: 'per-user' });
    return {
      put,
      comment: () => {
        let commentId = '';
        const at = new Date().toISOString();
        transact(
          root,
          actor,
          (state) => {
            commentId = nextId(state, 'comment');
            const comment = {
              ...{ commentId, body: `Comment ${commentId}`, author: actor, status: 'open' },
              ...{ replies: [], linkedRevisionIds: [], conflictsWithCommentIds: [] },
              anchor: { anchorId: nextId(state, 'anchor'), historical: {}, current: {} },
              ...{ createdAt: at, updatedAt: at },
            };
            return [{ type: 'comment.created', payload: { comment } }];
          },
          { historyMode: 'per-user' },
        );
        return commentId;
      },
      suggestion: (commentIds: string[] = []) => {
        let revisionId = '';
        const at = new Date().toISOString();
        transact(
          root,
          actor,
          (state) => {
            const batchId = nextId(state, 'batch');
            revisionId = nextId(state, 'revision');
            const batch = { batchId, name: batchId, status: 'open', revisionIds: [revisionId] };
            const revision = {
              ...{ revisionId, batchId, commentIds, status: 'pending', explanation: revisionId },
              ...{ createdAt: at, updatedAt: at },
            };
            return [
              { type: 'batch.created', payload: { batch } },
              { type: 'revision.proposed', payload: { revision } },
            ];
          },
          { historyMode: 'per-user' },
        );
        return revisionId;
      },
      reply: (commentId: string) =>
        put('comment.replied', { commentId, reply: { replyId: `REP-${commentId}-${clock}` } }),
      resolve: (commentId: string) =>
        put('comment.status_changed', { commentId, status: 'resolved' }),
      reopen: (commentId: string) => put('comment.reopened', { commentId }),
      accept: (revisionId: string) => put('revision.accepted', { revisionId }),
      conflict: (revisionId: string) => put('revision.conflicted', { revisionId }),
    };
  }

  /** The order by each entry's time alone, as versions before this one read. */
  const byTime = (events: readonly PalimtexEvent[]) =>
    [...events].sort(
      (a, b) =>
        a.at.localeCompare(b.at) ||
        (a.streamId ?? '').localeCompare(b.streamId ?? '') ||
        a.seq - b.seq ||
        a.eventId.localeCompare(b.eventId),
    );

  /** Entries about a thing that is not there yet when they are read: nobody sees them. */
  function notShown(events: readonly PalimtexEvent[]): string[] {
    const there = new Set<unknown>();
    return events.flatMap(({ eventId, payload }) => {
      const { comment, batch, revision } = payload as Record<string, Record<string, unknown>>;
      const about = [payload.commentId, payload.revisionId, revision?.batchId].concat(
        (revision?.commentIds as string[]) ?? [],
      );
      const missing = about.some((id) => id !== undefined && !there.has(id));
      there.add(comment?.commentId).add(batch?.batchId).add(revision?.revisionId);
      return missing ? [eventId] : [];
    });
  }

  it('shows a reply to what somebody wrote after an entry of theirs that was dated too late', () => {
    const root = makeTempProject();
    writes(root, 5, ann).comment(); // On a laptop whose clock is five minutes ahead.
    const second = writes(root, 1, ann).comment();
    writes(root, 3, ben).reply(second);
    writes(root, 4, ben).resolve(second);
    const state = projectState(readEvents(root).events);
    expect(state.comments.get(second)).toMatchObject({ status: 'resolved', replies: [{}] });
  });

  it('shows what is decided after an entry dated a year ahead, on things from before it and after it', () => {
    const root = makeTempProject();
    const earlier = writes(root, 0, ann).comment();
    const before = writes(root, 1, ann).suggestion();
    writes(root, 2 + YEAR / MINUTE, ann).comment();
    const after = writes(root, 3, ann).suggestion();
    writes(root, 4, ann).conflict(before);
    writes(root, 5, ann).resolve(earlier);
    // Others, and later than all of that: theirs is the last word.
    writes(root, 6, ben).accept(before);
    writes(root, 7, ben).accept(after);
    writes(root, 8, cara).reopen(earlier);
    const state = projectState(readEvents(root).events);
    expect(state.revisions.get(before)!.status).toBe('accepted');
    expect(state.revisions.get(after)!.status).toBe('accepted');
    expect(state.comments.get(earlier)!.status).toBe('reopened');
  });

  it('shows a reply to a comment by somebody whose clock is ahead all the time', () => {
    const root = makeTempProject();
    const comment = writes(root, 20, ann).comment();
    writes(root, 4, ben).reply(comment);
    writes(root, 24, ann).reply(comment);
    writes(root, 6, ben).resolve(comment);
    const state = projectState(readEvents(root).events);
    expect(state.comments.get(comment)).toMatchObject({ replies: [{}, {}], status: 'resolved' });
  });

  it('shows a PDF where it was moved to, though the clock of who moved it was an hour behind', () => {
    const root = makeTempProject();
    const [buildId, was, now] = ['BLD-000001', 'rendered_pdfs/archive/main.pdf', 'palimtex/a.pdf'];
    const { put } = writes(root, 60, ben);
    const build = { buildId, rootTex: 'main.tex', buildType: 'canonical', streamKey: 'x' };
    put('pdf.build_reserved', { reservation: build });
    writes(root, 61, ben).put('pdf.build_published', {
      build: { ...build, artifacts: { pdfRelPath: was } },
    });
    // By Ann's clock before the PDF was made, or even before its number was given.
    for (const clock of [2, 60.5]) {
      const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-evt-'));
      tempDirs.push(copy);
      fs.cpSync(root, copy, { recursive: true });
      const builds = [{ buildId, pdfRelPath: now }];
      writes(copy, clock, ann).put('pdf.artifacts_relocated', { moveId: 'm', builds });
      const { pdfBuilds } = projectState(readEvents(copy).events);
      expect(pdfBuilds.get(buildId)!.artifacts.pdfRelPath).toBe(now);
    }
  });

  it('two people’s entries of one moment are in the same order on every computer', () => {
    const root = makeTempProject();
    const comment = writes(root, 0, cara).comment();
    // In Danish “aa” is sorted after “z”.
    writes(root, 1, person('aaron')).resolve(comment);
    writes(root, 1, ben).reopen(comment);
    const script = `import { projectState, readEvents } from ${JSON.stringify(CORE_DIST)};
      console.log(projectState(readEvents(process.argv[1]).events).comments.get('${comment}').status);`;
    for (const language of ['en_US.UTF-8', 'da_DK.UTF-8']) {
      const said = execFileSync(process.execPath, ['--input-type=module', '-e', script, root], {
        encoding: 'utf8',
        env: { ...process.env, LC_ALL: language, LANG: language },
      });
      expect([language, said.trim()]).toEqual([language, 'reopened']);
    }
  });

  for (const [name, wrong] of [
    ['right', fc.constant(0)],
    [
      'sometimes behind',
      fc.oneof(
        { weight: 5, arbitrary: fc.constant(0) },
        fc.nat(20).map((m) => -m),
      ),
    ],
    ['sometimes ahead', fc.oneof({ weight: 5, arbitrary: fc.constant(0) }, fc.nat(20))],
    [
      'far off now and then',
      fc.oneof(
        { weight: 12, arbitrary: fc.constant(0) },
        fc.constantFrom(-1, 1).map((n) => (n * YEAR) / MINUTE),
      ),
    ],
  ] as const) {
    it(`with clocks ${name}: every entry is shown, and the history stays whole`, () => {
      const step = fc.record({
        who: fc.constantFrom(ann, ben, cara),
        what: fc.constantFrom(
          'comment',
          'suggestion',
          'reply',
          'resolve',
          'reopen',
          'accept',
          'conflict',
        ),
        which: fc.nat(100),
        wrong,
      });
      fc.assert(
        fc.property(fc.array(step, { minLength: 5, maxLength: 30 }), (steps) => {
          const root = makeTempProject();
          const comments: string[] = [];
          const suggestions: string[] = [];
          steps.forEach(({ who, what, which, wrong: off }, index) => {
            const write = writes(root, index + off, who);
            const comment = comments[which % Math.max(1, comments.length)];
            const suggestion = suggestions[which % Math.max(1, suggestions.length)];
            if (what === 'comment' || !comment) comments.push(write.comment());
            else if (what === 'suggestion') suggestions.push(write.suggestion([comment]));
            else if (what === 'accept' || what === 'conflict') {
              if (suggestion) write[what](suggestion);
            } else write[what](comment);
          });
          const { events } = readEvents(root);
          const old = byTime(events);
          expect(notShown(events)).toEqual([]);
          // Each file's entries are in the order they were written.
          expect(verifyChain(events)).toEqual({ ok: true });
          if (name === 'right') expect(events.map((e) => e.hash)).toEqual(old.map((e) => e.hash));
          fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
        }),
        { numRuns: 40, seed: 31 },
      );
    });
  }
});

describe('whose lock it is, and whether that program has ended', () => {
  const HOUR = 3_600_000;
  const machineDir = process.env[MACHINE_DIR_ENV];
  const uptime = nodeOs.uptime;
  /** This computer was started so long ago; or that cannot be told, as in an agent's sandbox. */
  const startedAgo = (ms: number | 'cannot be told') => {
    nodeOs.uptime = () => {
      if (typeof ms === 'number') return ms / 1000;
      throw Object.assign(new Error('A system error occurred: uv_uptime returned EPERM'), {
        code: 'ERR_SYSTEM_ERROR',
      });
    };
    syncBuiltinESMExports();
  };
  afterEach(() => {
    vi.restoreAllMocks();
    nodeOs.uptime = uptime;
    syncBuiltinESMExports();
    process.env[MACHINE_DIR_ENV] = machineDir;
  });

  const lockOf = (root: string) => path.join(root, 'palimtex', 'state', 'events.lock');
  const write = (root: string) =>
    transact(
      root,
      { kind: 'human', name: 'ann' },
      () => [{ type: 'round.started', payload: { roundId: 'R001' } }],
      { timeoutMs: 60 },
    );
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

  it('one left before the computer was started again is broken, though its number runs', () => {
    startedAgo(HOUR);
    const root = makeTempProject();
    fs.writeFileSync(lockOf(root), JSON.stringify({ ...thisProgram(), at: ago(2 * HOUR) }));
    expect(write(root)).toHaveLength(1);
    expect(fs.existsSync(lockOf(root))).toBe(false);
  });

  it('a program that runs keeps its lock when the clock is changed, either way', () => {
    startedAgo(HOUR);
    const now = Date.now;
    for (const moved of [120_000, -120_000]) {
      const root = makeTempProject();
      fs.writeFileSync(lockOf(root), JSON.stringify(thisProgram()));
      vi.spyOn(Date, 'now').mockImplementation(() => now() + moved);
      expect(() => write(root), `${moved} ms`).toThrowError(LockError);
      vi.restoreAllMocks();
      expect(readEvents(root).events).toEqual([]);
    }
  });

  it('one of another computer is never taken for one from before a restart here', () => {
    startedAgo(48 * HOUR);
    const root = makeTempProject();
    // The same program number runs here; the other computer has the same name.
    process.env[MACHINE_DIR_ENV] = path.join(root, 'the other computer');
    const there = { ...thisProgram(), at: ago(2 * HOUR) };
    process.env[MACHINE_DIR_ENV] = machineDir;
    startedAgo(HOUR);
    fs.writeFileSync(lockOf(root), JSON.stringify(there));
    expect(() => write(root)).toThrowError(LockError);
    // Nor where this computer, or that one, cannot keep a number of its own.
    const closed = path.join(root, 'main.tex');
    process.env[MACHINE_DIR_ENV] = closed;
    const unnamed = { ...thisProgram(), at: ago(2 * HOUR) };
    for (const [left, folder] of [
      [there, closed],
      [unnamed, closed],
      [unnamed, machineDir],
    ] as const) {
      process.env[MACHINE_DIR_ENV] = folder;
      fs.writeFileSync(lockOf(root), JSON.stringify(left));
      expect(() => write(root)).toThrowError(LockError);
    }
    fs.rmSync(lockOf(root));
    process.env[MACHINE_DIR_ENV] = closed;
    expect(write(root)).toHaveLength(1);
  });

  it('where the start of the computer cannot be read, all works, and no lock is taken by it', () => {
    startedAgo('cannot be told');
    const root = makeTempProject();
    expect(write(root)).toHaveLength(1);
    expect(fs.existsSync(lockOf(root))).toBe(false);
    fs.writeFileSync(lockOf(root), JSON.stringify({ ...thisProgram(), at: ago(48 * HOUR) }));
    expect(() => write(root)).toThrowError(LockError);
    // One whose program is gone is still broken.
    fs.writeFileSync(lockOf(root), JSON.stringify({ ...thisProgram(), pid: 999_999 }));
    expect(write(root)).toHaveLength(1);
  });

  it('what goes wrong before the lock is taken leaves no empty lock behind', () => {
    const root = makeTempProject();
    vi.spyOn(JSON, 'stringify').mockImplementation(() => {
      throw new Error('made up');
    });
    expect(() => write(root)).toThrowError('made up');
    vi.restoreAllMocks();
    expect(fs.existsSync(lockOf(root))).toBe(false);
  });

  it('a lock that stays taken is told in a sentence, without the path of a file', () => {
    const root = makeTempProject();
    fs.writeFileSync(lockOf(root), JSON.stringify(thisProgram()));
    expect(() => write(root)).toThrowError(
      /^Another program is working on this paper, or was cut off while it did\. Try again in a minute\.$/,
    );
  });
});

describe('a history file cut short: its whole lines are read, and the next entry gets its own', () => {
  const WRITER = { kind: 'human', name: 'ann' } as const;
  const MODES = ['single', 'per-user'] as const;
  function paper(mode: HistoryMode): { root: string; file: string } {
    const root = makeTempProject();
    initProject(root, { historyMode: mode });
    const history = path.join(root, 'palimtex', 'history');
    return {
      root,
      file: path.join(history, mode === 'single' ? 'events.jsonl' : 'users/human-ann.jsonl'),
    };
  }
  const write = (root: string, name: string) =>
    transact(root, WRITER, () => [{ type: 'round.started', payload: { roundId: name } }]);
  const namesRead = (root: string) => {
    const { events, truncatedTail } = readEvents(root);
    expect(verifyChain(events)).toEqual({ ok: true });
    expect(truncatedTail).toBe(false);
    return events.map(({ payload }) => payload.roundId);
  };
  /** Cut to `length` bytes, by a program stopped a while ago. */
  const cutTo = (file: string, bytes: Buffer, length: number) => {
    fs.writeFileSync(file, bytes.subarray(0, length));
    fs.utimesSync(file, new Date(), new Date(Date.now() - 60_000));
  };
  const keptFiles = (root: string) => {
    const folder = path.join(root, 'palimtex', 'state', 'unfinished-history');
    return fs.existsSync(folder)
      ? fs.readdirSync(folder).map((name) => fs.readFileSync(path.join(folder, name)))
      : [];
  };

  for (const mode of MODES) {
    it(`at every byte of the last line, then written to, then read (${mode})`, () => {
      const { root, file } = paper(mode);
      for (const name of ['R1', 'R2', 'R3']) write(root, name);
      const bytes = fs.readFileSync(file);
      const last = bytes.lastIndexOf(0x0a, bytes.length - 2) + 1;
      for (let length = last; length < bytes.length; length += 1) {
        fs.rmSync(path.join(root, 'palimtex', 'state', 'unfinished-history'), {
          recursive: true,
          force: true,
        });
        cutTo(file, bytes, length);
        // Read as it is, without what is unfinished; whole but for its line end, it counts.
        const whole = length === bytes.length - 1 ? ['R1', 'R2', 'R3'] : ['R1', 'R2'];
        expect(readEvents(root).events.map(({ payload }) => payload.roundId)).toEqual(whole);
        write(root, 'R4');
        expect(namesRead(root), `cut at ${length - last}`).toEqual([...whole, 'R4']);
        // As every version reads it: one whole entry on each line.
        const lines = fs.readFileSync(file, 'utf8').split('\n');
        expect(lines.pop()).toBe('');
        for (const line of lines) expect(JSON.parse(line)).toHaveProperty('seq');
        // The unfinished bytes are kept.
        const kept = keptFiles(root);
        expect(kept).toHaveLength(length === last ? 0 : 1);
        if (length > last) expect(kept[0]!.equals(bytes.subarray(0, length))).toBe(true);
      }
    });
  }

  it('whole entries before a cut are always read back, whatever is written and cut after', () => {
    const step = fc.oneof(
      fc.record({ write: fc.integer({ min: 1, max: 3 }) }),
      fc.record({ cutOff: fc.integer({ min: 1, max: 900 }) }),
    );
    fc.assert(
      fc.property(
        fc.constantFrom(...MODES),
        fc.array(step, { minLength: 2, maxLength: 8 }),
        (mode, steps) => {
          const { root, file } = paper(mode);
          let count = 0;
          let expected: string[] = [];
          for (const each of steps) {
            if ('write' in each) {
              for (let n = 0; n < each.write; n += 1) {
                const name = `R${(count += 1)} ü ${'x'.repeat(count % 7)}`;
                write(root, name);
                expected.push(name);
              }
              expect(namesRead(root)).toEqual(expected);
            } else if (fs.existsSync(file)) {
              const bytes = fs.readFileSync(file);
              const length = Math.max(0, bytes.length - each.cutOff);
              cutTo(file, bytes, length);
              const left = bytes.subarray(0, length);
              const ends = left.filter((byte) => byte === 0x0a).length;
              // Only its line end is gone: that one is whole as well.
              const alsoWhole = length > 0 && left.at(-1) !== 0x0a && bytes[length] === 0x0a;
              expected = expected.slice(0, ends + (alsoWhole ? 1 : 0));
              expect(readEvents(root).events.map(({ payload }) => payload.roundId)).toEqual(
                expected,
              );
            }
          }
          write(root, 'the last');
          expect(namesRead(root)).toEqual([...expected, 'the last']);
        },
      ),
      { numRuns: 40, endOnFailure: true },
    );
  });

  it('its end still on its way into the same file: waited for, and nothing of it is lost', async () => {
    const { root, file } = paper('single');
    for (const name of ['R1', 'R2', 'R3', 'R4']) write(root, name);
    const bytes = fs.readFileSync(file);
    const half = bytes.length - 330;
    fs.writeFileSync(file, bytes.subarray(0, half));
    const rest = path.join(root, 'rest');
    fs.writeFileSync(rest, bytes.subarray(half));
    // Another program goes on writing it in place, in two pieces.
    const arriving = spawn(process.execPath, [
      '-e',
      `const fs = require('fs'); const [file, rest, at] = process.argv.slice(1);
       const fd = fs.openSync(file, 'r+'); const bytes = fs.readFileSync(rest);
       setTimeout(() => fs.writeSync(fd, bytes, 0, 100, Number(at)), 600);
       setTimeout(() => fs.writeSync(fd, bytes, 100, bytes.length - 100, Number(at) + 100), 1800);`,
      file,
      rest,
      String(half),
    ]);
    const ended = new Promise((resolve) => arriving.on('exit', resolve));
    write(root, 'R5');
    await ended;
    expect(namesRead(root)).toEqual(['R1', 'R2', 'R3', 'R4', 'R5']);
    expect(keptFiles(root)).toEqual([]);
  });

  it('its end arriving after all, later than anybody waits: it goes into the kept file', () => {
    const { root, file } = paper('single');
    for (const name of ['R1', 'R2', 'R3']) write(root, name);
    const bytes = fs.readFileSync(file);
    cutTo(file, bytes, bytes.length - 40);
    const fd = fs.openSync(file, 'r+');
    write(root, 'R4');
    fs.writeSync(fd, bytes, bytes.length - 40, 40, bytes.length - 40);
    fs.closeSync(fd);
    expect(namesRead(root)).toEqual(['R1', 'R2', 'R4']);
    expect(keptFiles(root).map(String)).toEqual([bytes.toString()]);
  });

  it('what was put aside is told, by the write that did it too, until nothing of it is missing', () => {
    for (const mode of MODES) {
      const { root, file } = paper(mode);
      for (const name of ['R1', 'R2', 'R3']) write(root, name);
      const bytes = fs.readFileSync(file);
      const told = () =>
        verifyProject(root).findings.filter(({ code }) => code === 'TRUNCATED_EVENT_TAIL');
      const before = putAsideFromHistory(root);
      expect([before, told()]).toEqual([undefined, []]);
      // Only its line end was missing: the entry is in the history, and nothing is.
      cutTo(file, bytes, bytes.length - 1);
      write(root, 'R4');
      expect([putAsideFromHistory(root), told()]).toEqual([undefined, []]);

      const folder = path.join(root, 'palimtex', 'state', 'unfinished-history');
      const earlier = fs.readdirSync(folder);
      const whole = fs.readFileSync(file);
      cutTo(file, whole, whole.length - 40);
      write(root, 'R5');
      const kept = fs.readdirSync(folder).find((name) => !earlier.includes(name))!;
      const said = putAsideFromHistory(root)!;
      expect(said).toContain(`palimtex/state/unfinished-history/${kept}`);
      expect(said).toMatch(/^The last entry of the paper’s history was not whole/);
      expect(told()).toMatchObject([{ severity: 'warning', message: said }]);
      // Its rest arrives where it was put: its entry is still not in the history.
      fs.writeFileSync(path.join(folder, kept), whole);
      expect(putAsideFromHistory(root)).toBe(said);
      fs.rmSync(path.join(folder, kept));
      expect([putAsideFromHistory(root), told()]).toEqual([undefined, []]);
    }
  });

  it('on a drive that allows no second name for a file, its rest goes into the kept file too', () => {
    const { root, file } = paper('single');
    for (const name of ['R1', 'R2', 'R3']) write(root, name);
    const bytes = fs.readFileSync(file);
    cutTo(file, bytes, bytes.length - 40);
    const fd = fs.openSync(file, 'r+');
    const { linkSync } = nodeFs;
    nodeFs.linkSync = () => {
      throw Object.assign(new Error('operation not supported'), { code: 'ENOTSUP' });
    };
    syncBuiltinESMExports();
    try {
      write(root, 'R4');
    } finally {
      nodeFs.linkSync = linkSync;
      syncBuiltinESMExports();
    }
    fs.writeSync(fd, bytes, bytes.length - 40, 40, bytes.length - 40);
    fs.closeSync(fd);
    expect(namesRead(root)).toEqual(['R1', 'R2', 'R4']);
    expect(keptFiles(root).map(String)).toEqual([bytes.toString()]);
  });

  it('on a drive whose clock is behind, it is waited for all the same', () => {
    const { root, file } = paper('single');
    for (const name of ['R1', 'R2', 'R3']) write(root, name);
    const bytes = fs.readFileSync(file);
    // Written just now, by the drive's clock, which is a minute behind.
    cutTo(file, bytes, bytes.length - 40);
    const { statSync } = nodeFs;
    nodeFs.statSync = ((at: fs.PathLike, ...rest: []) => {
      const stat = statSync(at, ...rest);
      if (stat && String(at).endsWith('events.lock')) stat.mtimeMs -= 60_000;
      return stat;
    }) as typeof statSync;
    syncBuiltinESMExports();
    // While it waits, the rest arrives.
    const wait = vi.spyOn(Atomics, 'wait').mockImplementation(() => {
      fs.writeFileSync(file, bytes);
      return 'timed-out';
    });
    try {
      write(root, 'R4');
    } finally {
      nodeFs.statSync = statSync;
      syncBuiltinESMExports();
      wait.mockRestore();
    }
    expect(namesRead(root)).toEqual(['R1', 'R2', 'R3', 'R4']);
    expect(keptFiles(root)).toEqual([]);
  });

  it('one that never stops changing is not written to: that is said, and nothing is changed', () => {
    const { root, file } = paper('single');
    write(root, 'R1');
    fs.appendFileSync(file, '{"half');
    const now = fs.readFileSync(file, 'utf8');
    expect(() =>
      mendHistoryFile(root, file, { leftAloneMs: 5_000, stillArrivingMs: 300 }),
    ).toThrowError(/still arriving on this computer\. Nothing was recorded\. Try again/);
    expect(fs.readFileSync(file, 'utf8')).toBe(now);
  });
});
