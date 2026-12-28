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
import { idNamePartOf } from '../src/events/ids.js';
import {
  MINUTE,
  nextIdAs01,
  ownFile,
  person,
  slugOf,
  writeAs01,
  writesWith,
} from './support/history.js';
import { plain } from './support/numbers.js';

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
    let roundId = '';

    const batch1 = transact(root, actor, (state) => {
      roundId = nextId(state, 'round');
      expect(roundId).toMatch(/^R-[a-z0-9]{4}-001$/);
      const next = (kind: Parameters<typeof nextId>[1]) => plain(nextId(state, kind));
      // Comments and suggestions are counted together.
      expect([next('comment'), next('revision')]).toEqual(['C001', 'REV-002']);
      expect(next('batch')).toBe('BATCH-001');
      expect(next('anchor')).toBe('ANC-0001');
      expect(next('session')).toBe('SES-001');
      return [
        { type: 'project.initialized', payload: { rootTex: 'main.tex' } },
        { type: 'round.started', payload: { roundId, name: 'Initial review' } },
      ];
    });
    expect(batch1).toHaveLength(2);
    // After the entry that says whose file it is.
    expect(batch1[0]?.seq).toBe(2);
    expect(batch1[0]?.eventId).toMatch(/^EVT-w-[a-z0-9]{4}-000002$/);
    expect(batch1[1]?.seq).toBe(3);

    transact(root, actor, (state) => [
      { type: 'round.completed', payload: { roundId: state.activeRoundId, gitCommit: 'abc123' } },
      // Forward-compat unknown event type should be ignored cleanly by projector.
      { type: 'future.custom_event', payload: { x: 1 } },
    ]);

    const log = readEvents(root);
    const { events, truncatedTail } = log;
    expect(truncatedTail).toBe(false);
    expect(events).toHaveLength(5);
    expect(verifyChain(log)).toEqual({ ok: true });

    const state = projectState(events);
    expect(state.initialized).toBe(true);
    expect(state.rootTex).toBe('main.tex');
    expect(state.activeRoundId).toBeUndefined();
    expect(state.rounds.get(roundId)).toMatchObject({
      roundId,
      status: 'completed',
      gitCommit: 'abc123',
    });

    // Tamper detection
    const tampered = log.files[0]!.entries.map((e, idx) =>
      idx === 2 ? { ...e, payload: { ...e.payload, name: 'tampered' } } : e,
    );
    const files = [{ name: 'events.jsonl', entries: tampered }];
    expect(verifyChain({ files })).toEqual({ ok: false, badSeq: 3 });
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
    const ids = [canonical, aborted, proposed, supplement].map(
      ([event]) => (event!.payload.reservation as { buildId: string }).buildId,
    ) as [string, string, string, string];
    expect(ids.map(plain)).toEqual(['BLD-000001', 'BLD-000002', 'BLD-000003', 'BLD-000004']);

    const state = projectState(readEvents(root).events);
    expect(state.counters.build).toBe(4);
    expect(state.pdfBuilds.size).toBe(3);
    expect(state.pdfBuildReservations.get(ids[1])).toMatchObject({
      status: 'aborted',
      abortReason: 'simulated failure',
    });
    expect(state.pdfBuildStreams.get(pdfBuildStreamKey('main.tex', 'canonical'))).toMatchObject({
      latestBuildId: ids[0],
    });
    expect(state.pdfBuildStreams.get(pdfBuildStreamKey('main.tex', 'proposed'))).toMatchObject({
      latestBuildId: ids[2],
    });
    expect(
      state.pdfBuildStreams.get(pdfBuildStreamKey('supplement.tex', 'canonical')),
    ).toMatchObject({ latestBuildId: ids[3] });
    expect(state.pdfBuilds.get(ids[0])).toMatchObject({
      rootTex: 'main.tex',
      buildType: 'canonical',
      pinned: false,
      artifactLifecycle: 'retained',
    });
  });

  it('does not downgrade a terminal build reservation when per-user streams merge out of order', () => {
    const root = makeTempProject();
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

    const [z, a]: EventActor[] = [
      { kind: 'human', name: 'z' },
      { kind: 'agent', name: 'a' },
    ];
    const reserved = [{ type: 'pdf.build_reserved', payload: { reservation }, at }];
    writeAs01(root, z!, () => reserved, 'per-user');
    writeAs01(
      root,
      a!,
      () => [{ type: 'pdf.build_published', payload: { build }, at }],
      'per-user',
    );

    const events = readEvents(root).events;
    expect(events.map((event) => event.type)).toEqual([
      'pdf.build_published',
      'pdf.build_reserved',
    ]);
    expect(projectState(events).pdfBuildReservations.get(buildId)?.status).toBe('published');
  });

  it('reads what is whole of a file whose last line is cut short, or that has a damaged one', () => {
    const root = makeTempProject();
    const actor = { kind: 'system' as const, name: 'test' };
    const setUp = { type: 'project.initialized', payload: { rootTex: 'main.tex' } };
    writeAs01(root, actor, () => [setUp], 'single');

    const eventsPath = path.join(root, 'palimtex', 'history', 'events.jsonl');
    fs.appendFileSync(eventsPath, '{"schemaVersion":1,"seq":2,"trun');

    const res = readEvents(root);
    expect(res.truncatedTail).toBe(true);
    expect(res.events).toHaveLength(1);

    // With its line end it is a damaged line, which nothing will finish (KF-D154).
    fs.appendFileSync(eventsPath, 'cated\n');
    const damaged = readEvents(root);
    expect(damaged.events).toEqual(res.events);
    expect(damaged).toMatchObject({
      truncatedTail: false,
      files: [{ name: 'events.jsonl', damaged: [{ line: 2, after: 1 }] }],
    });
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

    const log = readEvents(root);
    const { events, truncatedTail } = log;
    expect(truncatedTail).toBe(false);
    // One computer, so one file, whichever program wrote.
    expect(events).toHaveLength(101);
    expect(events.map((e) => e.seq)).toEqual(Array.from({ length: 101 }, (_, i) => i + 1));
    expect(new Set(events.map((e) => e.streamId)).size).toBe(1);
    expect(verifyChain(log)).toEqual({ ok: true });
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
    expect(events).toHaveLength(2001);

    // Warmup + timed replay
    projectState(events);
    const t0 = performance.now();
    const state = projectState(events);
    const elapsed = performance.now() - t0;

    expect(state.rounds.size).toBe(1000);
    expect(elapsed).toBeLessThan(50);
  });

  it('two computers write a file each, whoever acts there, and a sync client’s copy counts once', () => {
    const dir = makeTempProject();
    const text =
      '\\documentclass{article}\n\\begin{document}\nFirst sentence here.\n\\end{document}\n';
    fs.writeFileSync(path.join(dir, 'main.tex'), text, 'utf8');
    const say = (actor: EventActor, body: string) =>
      createComment(dir, actor, {
        body,
        anchor: { relPath: 'main.tex', from: text.indexOf('First'), to: text.indexOf(' here') },
      }).commentId;
    const [alice, bob, claude]: EventActor[] = [
      person('Alice'),
      person('Bob'),
      { kind: 'agent', name: 'claude' },
    ];
    const here = [say(alice!, 'Clarify it.'), say(claude!, 'I can.'), say(person('Al'), 'Do.')];
    const machineDir = process.env[MACHINE_DIR_ENV]!;
    process.env[MACHINE_DIR_ENV] = path.join(dir, 'the other computer');
    const there = say(bob!, 'Expand it.');
    process.env[MACHINE_DIR_ENV] = machineDir;

    expect(new Set(here.map(idNamePartOf)).size).toBe(1);
    expect(idNamePartOf(there)).not.toBe(idNamePartOf(here[0]!));
    expect([...here, there].map(plain)).toEqual(['C001', 'C002', 'C003', 'C001']);
    const users = path.join(dir, 'palimtex', 'history', 'users');
    const files = fs.readdirSync(users).sort();
    expect(files).toEqual([here[0]!, there].map((id) => `w-${idNamePartOf(id)}.jsonl`).sort());
    expect(fs.existsSync(path.join(users, '..', 'events.jsonl'))).toBe(false);

    fs.copyFileSync(
      path.join(users, files[0]!),
      path.join(users, files[0]!.replace('.jsonl', ' (1).jsonl')),
    );
    const log = readEvents(dir);
    expect(log.truncatedTail).toBe(false);
    expect(verifyChain(log)).toEqual({ ok: true });
    expect(projectState(log.events).comments.size).toBe(4);
  });
});

describe('the order of a history kept in several files, when a clock was wrong', () => {
  const YEAR = 365 * 24 * 60 * MINUTE;
  const [ann, ben, cara] = ['ann', 'ben', 'cara'].map(person) as [
    EventActor,
    EventActor,
    EventActor,
  ];

  const writes = writesWith(
    (root, actor, work) => writeAs01(root, actor, work, 'per-user', true),
    nextIdAs01,
  );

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
          const log = readEvents(root);
          const { events } = log;
          const old = byTime(events);
          expect(notShown(events)).toEqual([]);
          expect(verifyChain(log)).toEqual({ ok: true });
          // Each file's entries are in the order they were written.
          for (const streamId of [ann, ben, cara].map(slugOf)) {
            const numbers = events.filter((e) => e.streamId === streamId).map(({ seq }) => seq);
            expect(numbers).toEqual(numbers.map((_seq, index) => index + 1));
          }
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
  const write = (root: string, name: string) =>
    transact(root, WRITER, () => [{ type: 'round.started', payload: { roundId: name } }]);
  /** A paper with these entries, and the file they are in. */
  function paper(...names: string[]): { root: string; file: string } {
    const root = makeTempProject();
    for (const name of names) write(root, name);
    return { root, file: ownFile(root) };
  }
  /** The names read, without the entries that say whose a file is. */
  const namesIn = (root: string) =>
    readEvents(root).events.flatMap(({ payload }) => (payload.roundId as string | undefined) ?? []);
  const namesRead = (root: string) => {
    const log = readEvents(root);
    expect(verifyChain(log)).toEqual({ ok: true });
    expect(log.truncatedTail).toBe(false);
    return namesIn(root);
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

  // Every fourth byte in each: all of them in one test take half a minute on a busy computer.
  it.each([0, 1, 2, 3])(
    'at byte %i of the last line and every fourth after, then written to, then read',
    (first) => {
      const { root, file } = paper('R1', 'R2', 'R3');
      const users = path.dirname(file);
      const state = path.join(root, 'palimtex', 'state');
      const kept = path.join(root, 'kept');
      fs.cpSync(state, kept, { recursive: true });
      const note = path.join(process.env[MACHINE_DIR_ENV]!, 'writers');
      fs.cpSync(note, path.join(root, 'kept note'), { recursive: true });
      const bytes = fs.readFileSync(file);
      const last = bytes.lastIndexOf(0x0a, bytes.length - 2) + 1;
      for (let length = last + first; length < bytes.length; length += 4) {
        for (const [from, to] of [
          [kept, state],
          [path.join(root, 'kept note'), note],
        ] as const) {
          fs.rmSync(to, { recursive: true, force: true });
          fs.cpSync(from, to, { recursive: true });
        }
        for (const name of fs.readdirSync(users)) fs.rmSync(path.join(users, name));
        cutTo(file, bytes, length);
        // Read as it is, without what is unfinished; whole but for its line end, it counts.
        const whole = length === bytes.length - 1 ? ['R1', 'R2', 'R3'] : ['R1', 'R2'];
        expect(namesIn(root)).toEqual(whole);
        write(root, 'R4');
        expect(namesRead(root), `cut at ${length - last}`).toEqual([...whole, 'R4']);
        // The file goes on only where it was left; without its last entry, another one is started.
        expect(fs.readdirSync(users)).toHaveLength(length === bytes.length - 1 ? 1 : 2);
        // As every version reads it: one whole entry on each line.
        const lines = fs.readFileSync(file, 'utf8').split('\n');
        expect(lines.pop()).toBe('');
        for (const line of lines) expect(JSON.parse(line)).toHaveProperty('seq');
        // The unfinished bytes are kept.
        const aside = keptFiles(root);
        expect(aside).toHaveLength(length === last ? 0 : 1);
        if (length > last) expect(aside[0]!.equals(bytes.subarray(0, length))).toBe(true);
      }
    },
  );

  it('whole entries before a cut are always read back, whatever is written and cut after', () => {
    const step = fc.oneof(
      fc.record({ write: fc.integer({ min: 1, max: 3 }) }),
      fc.record({ cutOff: fc.integer({ min: 1, max: 2500 }) }),
    );
    fc.assert(
      fc.property(fc.array(step, { minLength: 2, maxLength: 8 }), (steps) => {
        const { root } = paper('R0');
        const users = path.join(root, 'palimtex', 'history', 'users');
        let count = 0;
        let expected = ['R0'];
        /** The file written last, and the names in it. */
        const written = () => {
          const { streamId } = readEvents(root).events.at(-1)!;
          const file = path.join(users, `${streamId}.jsonl`);
          const { entries } = readEvents(root).files.find(
            ({ name }) => name === `users/${streamId}.jsonl`,
          )!;
          return { file, names: entries.map(({ payload }) => payload.roundId) };
        };
        for (const each of steps) {
          if ('write' in each) {
            for (let n = 0; n < each.write; n += 1) {
              const name = `R${(count += 1)} ü ${'x'.repeat(count % 7)}`;
              write(root, name);
              expected.push(name);
            }
            expect(namesRead(root)).toEqual(expected);
          } else if (expected.length > 0 && !readEvents(root).truncatedTail) {
            const { file, names } = written();
            const bytes = fs.readFileSync(file);
            const length = Math.max(0, bytes.length - each.cutOff);
            cutTo(file, bytes, length);
            const left = bytes.subarray(0, length);
            const ends = left.filter((byte) => byte === 0x0a).length;
            // Only its line end is gone: that one is whole as well.
            const alsoWhole = length > 0 && left.at(-1) !== 0x0a && bytes[length] === 0x0a;
            const gone = names.slice(ends + (alsoWhole ? 1 : 0));
            expected = expected.filter((name) => !gone.includes(name));
            expect(namesIn(root)).toEqual(expected);
          }
        }
        write(root, 'the last');
        expect(namesRead(root)).toEqual([...expected, 'the last']);
      }),
      { numRuns: 40, endOnFailure: true },
    );
  });

  it('its end still on its way into the same file: waited for, and nothing of it is lost', async () => {
    const { root, file } = paper('R1', 'R2', 'R3', 'R4');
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
    const { root, file } = paper('R1', 'R2', 'R3');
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
    const { root, file } = paper('R1', 'R2', 'R3');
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
  });

  it('on a drive that allows no second name for a file, its rest goes into the kept file too', () => {
    const { root, file } = paper('R1', 'R2', 'R3');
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
    const { root, file } = paper('R1', 'R2', 'R3');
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
    const { root, file } = paper('R1');
    fs.appendFileSync(file, '{"half');
    const now = fs.readFileSync(file, 'utf8');
    expect(() =>
      mendHistoryFile(root, file, { leftAloneMs: 5_000, stillArrivingMs: 300 }),
    ).toThrowError(/still arriving on this computer\. Nothing was recorded\. Try again/);
    expect(fs.readFileSync(file, 'utf8')).toBe(now);
  });
});
