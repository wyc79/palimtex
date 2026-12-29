import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type EventActor,
  HistoryReader,
  MACHINE_DIR_ENV,
  type PalimtexEvent,
  acceptRevisions,
  convertLegacyHistory,
  createComment,
  hasLegacy01History,
  hasLostLines,
  historyProblemIn,
  initProject,
  markLegacyConversionNoticeSeen,
  missingParts,
  projectState,
  proposeRevisions,
  readCurrentState,
  readEvents,
  readLegacyConversionNotice,
  verifyChain,
} from '@palimtex/core';
import { checkHistory } from '../src/events/whole.js';
import { makeOp } from '../src/source/ops.js';
import {
  type HistoryMode,
  damageLine,
  mergeAs01,
  nextIdAs01,
  person,
  writeAs01,
  writesWith,
} from './support/history.js';

const dirs: string[] = [];
const ownMachine = process.env[MACHINE_DIR_ENV];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  process.env[MACHINE_DIR_ENV] = ownMachine;
  while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-convert01-')));
  dirs.push(dir);
  process.env[MACHINE_DIR_ENV] = tempDirOnly();
  return dir;
}

function tempDirOnly(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-machine01-')));
  dirs.push(dir);
  return dir;
}

const TEXT =
  '\\documentclass{article}\n\\begin{document}\nThe lighthouse lamp burns all night.\n\\end{document}\n';

function paper(): string {
  const root = tempDir();
  fs.writeFileSync(path.join(root, 'main.tex'), TEXT);
  initProject(root, { rootTex: 'main.tex' });
  return root;
}

const [ann, ben] = [person('Ann'), person('Ben')];
const old = (mode: HistoryMode) =>
  writesWith((root, actor, work) => writeAs01(root, actor, work, mode), nextIdAs01);

const historyFile = (root: string, rel = 'events.jsonl') =>
  path.join(root, 'palimtex', 'history', ...rel.split('/'));

const listFiles = (dir: string): string[] => {
  if (!fs.existsSync(dir)) return [];
  return (fs.readdirSync(dir, { recursive: true }) as string[])
    .filter((rel) => fs.statSync(path.join(dir, rel)).isFile())
    .sort();
};

const normalizeActors = (value: unknown): unknown => {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(normalizeActors);
  return Object.fromEntries(
    Object.entries(value).flatMap(([k, v]) =>
      k === 'fromComputer' ? [] : [[k, normalizeActors(v)]],
    ),
  );
};

const stateSnapshot = (events: PalimtexEvent[]) => {
  const s = projectState(events);
  return normalizeActors({
    initialized: s.initialized,
    rootTex: s.rootTex,
    activeRoundId: s.activeRoundId,
    rounds: [...s.rounds.entries()],
    anchors: [...s.anchors.entries()],
    comments: [...s.comments.entries()],
    batches: [...s.batches.entries()],
    revisions: [...s.revisions.entries()],
    sessions: [...s.sessions.entries()],
    pdfBuilds: [...s.pdfBuilds.entries()],
    checkpoints: [...s.checkpoints.entries()],
    agentRequests: [...s.agentRequests.entries()],
    counters: s.counters,
  });
};

describe('Proposal D: convert 0.1 history once (convert-01)', () => {
  it('detects legacy 0.1 files and ignores 0.2 stream files and their conflict copies', () => {
    const root = paper();
    expect(hasLegacy01History(root)).toBe(false);

    createComment(root, ann, {
      body: 'Pure 0.2 comment.',
      anchor: { relPath: 'main.tex', from: 40, to: 50 },
    });
    expect(hasLegacy01History(root)).toBe(false);

    // Sync conflict copy of a 0.2 writer stream is still 0.2, not legacy 0.1.
    const usersDir = path.join(root, 'palimtex', 'history', 'users');
    const [own] = fs.readdirSync(usersDir).filter((n) => /^w-/.test(n));
    fs.copyFileSync(
      path.join(usersDir, own!),
      path.join(usersDir, own!.replace('.jsonl', ' (conflicted copy).jsonl')),
    );
    expect(hasLegacy01History(root)).toBe(false);

    // Top-level events.jsonl or non-0.2 users/*.jsonl triggers legacy detection.
    const eventsPath = historyFile(root, 'events.jsonl');
    fs.writeFileSync(eventsPath, '');
    expect(hasLegacy01History(root)).toBe(true);
    fs.rmSync(eventsPath);
    expect(hasLegacy01History(root)).toBe(false);

    fs.writeFileSync(historyFile(root, 'events (Ann copy).jsonl'), '');
    expect(hasLegacy01History(root)).toBe(true);
    fs.rmSync(historyFile(root, 'events (Ann copy).jsonl'));

    fs.writeFileSync(historyFile(root, 'users/human-ann.jsonl'), '');
    expect(hasLegacy01History(root)).toBe(true);
  });

  it('converts single-file events.jsonl into legacy-<hash8>.jsonl, backs up verbatim, and is idempotent', () => {
    const root = paper();
    const w = old('single')(root, 1, ann);
    const c1 = w.comment('Check the lamp.');
    w.reply(c1, 'Verified.');
    const rawBefore = fs.readFileSync(historyFile(root, 'events.jsonl'));
    const preState = stateSnapshot(readEvents(root, { isForAll: true }).events);

    const res = convertLegacyHistory(root);
    expect(res.converted).toBe(true);
    expect(res.dryRun).toBe(false);
    expect(res.legacyFiles).toEqual(['events.jsonl']);
    expect(res.convertedFile).toMatch(/^palimtex\/history\/users\/legacy-[0-9a-f]{8}\.jsonl$/);
    expect(res.backupDir).toMatch(/^palimtex\/state\/history-0\.1-backup\/\d{4}-\d{2}-\d{2}-\d{6}/);
    expect(res.eventCount).toBe(2);
    expect(res.chainValid).toBe(true);
    expect(res.uncertain).toEqual([]);

    // Legacy file removed; converted file present with streamId, actor.fromComputer, valid chain.
    expect(hasLegacy01History(root)).toBe(false);
    expect(fs.existsSync(historyFile(root, 'events.jsonl'))).toBe(false);
    const convertedAbs = path.join(root, ...res.convertedFile!.split('/'));
    expect(fs.existsSync(convertedAbs)).toBe(true);
    const convertedLines = fs
      .readFileSync(convertedAbs, 'utf8')
      .trimEnd()
      .split('\n')
      .map((l) => JSON.parse(l) as PalimtexEvent);
    expect(convertedLines).toHaveLength(2);
    for (const entry of convertedLines) {
      expect(entry.streamId).toMatch(/^legacy-[0-9a-f]{8}$/);
      expect(entry.actor.fromComputer).toBeTruthy();
    }

    // Verbatim backup matches original bytes.
    const backupAbs = path.join(root, ...res.backupDir!.split('/'));
    expect(fs.readFileSync(path.join(backupAbs, 'events.jsonl'))).toEqual(rawBefore);

    // Post-conversion read matches pre-conversion state and passes verifyChain.
    const postLog = readEvents(root);
    expect(verifyChain(postLog)).toEqual({ ok: true });
    expect(stateSnapshot(postLog.events)).toEqual(preState);

    // One-time notice record created with seen: false, then can be marked seen.
    const notice = readLegacyConversionNotice(root);
    expect(notice).toMatchObject({
      convertedFile: res.convertedFile,
      backupDir: res.backupDir,
      legacyFiles: ['events.jsonl'],
      eventCount: 2,
      uncertain: [],
      seen: false,
    });
    markLegacyConversionNoticeSeen(root);
    expect(readLegacyConversionNotice(root)?.seen).toBe(true);

    // Second call is an idempotent no-op.
    const second = convertLegacyHistory(root);
    expect(second).toEqual({
      converted: false,
      dryRun: false,
      legacyFiles: [],
      eventCount: 0,
      chainValid: true,
      uncertain: [],
    });
  });

  it('resolves per-user files, sync-conflict copies, and duplicate IDs cleanly', () => {
    const root = paper();
    const other = tempDir();
    fs.cpSync(root, other, { recursive: true });

    old('per-user')(root, 1, ann).comment('Base comment');
    fs.cpSync(
      historyFile(root, 'users/human-ann.jsonl'),
      historyFile(other, 'users/human-ann.jsonl'),
    );

    const cRoot = old('per-user')(root, 2, ann).comment('Branch one');
    const cOther = old('per-user')(other, 3, ann).comment('Branch two');
    expect(cOther).toBe(cRoot);

    // Add a sync-conflict copy + Ben's per-user stream.
    fs.copyFileSync(
      historyFile(other, 'users/human-ann.jsonl'),
      historyFile(root, 'users/human-ann (conflicted copy).jsonl'),
    );
    old('per-user')(root, 4, ben).comment('Ben note');

    const preEvents = readEvents(root, { isForAll: true }).events;
    const preState = stateSnapshot(preEvents) as { comments: unknown[] };
    expect(preState.comments).toHaveLength(4);

    const res = convertLegacyHistory(root);
    expect(res.converted).toBe(true);
    expect(res.chainValid).toBe(true);
    expect(res.legacyFiles.sort()).toEqual([
      'users/human-ann (conflicted copy).jsonl',
      'users/human-ann.jsonl',
      'users/human-ben.jsonl',
    ]);
    expect(hasLegacy01History(root)).toBe(false);

    const postLog = readEvents(root);
    expect(verifyChain(postLog)).toEqual({ ok: true });
    expect(postLog.twice.size).toBe(0);
    expect(stateSnapshot(postLog.events)).toEqual(preState);
    const ids = [...projectState(postLog.events).comments.keys()];
    expect(new Set(ids).size).toBe(4);
  });

  it('collects uncertain items from 0.1 inner-folder merges and preserves unsure entries unplaced', () => {
    const root = paper();
    const inner = paper();

    // Outer creates C001 + reply, inner creates C001 + reply/resolve, then merged via 0.1 style.
    const wOuter = old('per-user')(root, 20, ann);
    const cOuter = wOuter.comment('Outer comment');
    wOuter.reply(cOuter, 'Outer reply');

    const wInner = old('per-user')(inner, 5, ann);
    const cInner = wInner.comment('Inner comment');
    wInner.resolve(cInner);

    mergeAs01(root, inner);
    const preEvents = readEvents(root, { isForAll: true }).events;
    const preState = stateSnapshot(preEvents);

    const res = convertLegacyHistory(root);
    expect(res.converted).toBe(true);
    expect(res.chainValid).toBe(true);
    expect(res.uncertain.length).toBeGreaterThan(0);
    expect(res.uncertain.some((u) => u.kind === 'inner-folder' || u.kind === 'ambiguous')).toBe(
      true,
    );

    const postLog = readEvents(root);
    expect(verifyChain(postLog)).toEqual({ ok: true });
    expect(stateSnapshot(postLog.events)).toEqual(preState);
  });

  it('preserves damaged lines safely without silently dropping them, keeping stand-ins and chain valid', () => {
    const root = paper();
    const w = old('single')(root, 1, ann);
    w.comment('First');
    const c2 = w.comment('Lost comment');
    w.reply(c2, 'Reply to lost');
    const file = historyFile(root, 'events.jsonl');
    damageLine(file, 2, 'cut');
    const rawDamaged = fs.readFileSync(file);

    const preLog = readEvents(root, { isForAll: true });
    expect(hasLostLines(preLog.files)).toBe(true);
    const preState = stateSnapshot(preLog.events);

    const res = convertLegacyHistory(root);
    expect(res.converted).toBe(true);
    expect(res.chainValid).toBe(true);
    expect(res.uncertain.some((u) => u.kind === 'damaged')).toBe(true);

    // Backup holds verbatim damaged file.
    const backupAbs = path.join(root, ...res.backupDir!.split('/'));
    expect(fs.readFileSync(path.join(backupAbs, 'events.jsonl'))).toEqual(rawDamaged);

    // Converted file still preserves the damaged line so hasLostLines remains true and stand-in works!
    const postLog = readEvents(root);
    expect(verifyChain(postLog)).toEqual({ ok: true });
    expect(hasLostLines(postLog.files)).toBe(true);
    expect(stateSnapshot(postLog.events)).toEqual(preState);
    expect(projectState(postLog.events).comments.get(c2)?.replies[0]?.body).toBe('Reply to lost');
  });

  it('preserves truncatedTail fragment safely and reports truncated in uncertain', () => {
    const root = paper();
    const w = old('single')(root, 1, ann);
    w.comment('Intact');
    const file = historyFile(root, 'events.jsonl');
    fs.appendFileSync(file, '{"schemaVersion":2,"seq":2,"type":"comment.created"');

    const res = convertLegacyHistory(root);
    expect(res.converted).toBe(true);
    expect(res.chainValid).toBe(true);
    expect(res.uncertain.some((u) => u.kind === 'truncated')).toBe(true);
    const postLog = readEvents(root);
    expect(hasLostLines(postLog.files)).toBe(true);
    expect(verifyChain(postLog)).toEqual({ ok: true });
  });

  it('HistoryReader (isLook: true) NEVER converts a 0.1 paper', async () => {
    const root = paper();
    old('single')(root, 1, ann).comment('Untouched 0.1');
    const beforeFiles = listFiles(path.join(root, 'palimtex'));

    const reader = new HistoryReader(root);
    const syncLog = reader.now();
    const asyncLog = await reader.later();
    expect(syncLog.events).toHaveLength(1);
    expect(asyncLog.events).toHaveLength(1);
    expect(hasLegacy01History(root)).toBe(true);
    expect(listFiles(path.join(root, 'palimtex'))).toEqual(beforeFiles);
  });

  it('dryRun reports full conversion details without mutating disk', () => {
    const root = paper();
    const w = old('single')(root, 1, ann);
    w.comment('One');
    w.comment('Two');
    damageLine(historyFile(root, 'events.jsonl'), 1, 'garbled');
    const beforeFiles = listFiles(path.join(root, 'palimtex'));

    const res = convertLegacyHistory(root, { dryRun: true });
    expect(res.converted).toBe(true);
    expect(res.dryRun).toBe(true);
    expect(res.legacyFiles).toEqual(['events.jsonl']);
    expect(res.convertedFile).toMatch(/^palimtex\/history\/users\/legacy-[0-9a-f]{8}\.jsonl$/);
    expect(res.backupDir).toMatch(/^palimtex\/state\/history-0\.1-backup\//);
    expect(res.chainValid).toBe(true);
    expect(res.uncertain.some((u) => u.kind === 'damaged')).toBe(true);

    // Zero disk mutations!
    expect(hasLegacy01History(root)).toBe(true);
    expect(listFiles(path.join(root, 'palimtex'))).toEqual(beforeFiles);
    expect(fs.existsSync(path.join(root, 'palimtex', 'state', 'events.lock'))).toBe(false);
    expect(readLegacyConversionNotice(root)).toBeUndefined();
  });

  it('convertLegacyHistory followed by transact appends cleanly to w-<code>.jsonl with a valid chain', () => {
    const root = paper();
    const w = old('single')(root, 1, ann);
    w.comment('From 0.1');

    const conv = convertLegacyHistory(root);
    expect(conv.converted).toBe(true);
    expect(hasLegacy01History(root)).toBe(false);

    const op = makeOp(
      TEXT,
      'main.tex',
      TEXT.indexOf('lamp'),
      TEXT.indexOf('lamp') + 4,
      'lantern',
      'replace',
    );
    const prop = proposeRevisions(root, { kind: 'agent', name: 'helper' } as EventActor, {
      revisions: [{ explanation: 'Use lantern', sourceOps: [op] }],
    });

    const log = readEvents(root);
    expect(verifyChain(log)).toEqual({ ok: true });
    expect(log.files.some((f) => /^users\/legacy-[0-9a-f]{8}\.jsonl$/.test(f.name))).toBe(true);
    expect(log.files.some((f) => /^users\/w-[a-z0-9]+\.jsonl$/.test(f.name))).toBe(true);

    const accepted = acceptRevisions(root, ann, [prop.revisions[0]!.revisionId]);
    expect(accepted.acceptedRevisionIds).toHaveLength(1);
    expect(verifyChain(readEvents(root))).toEqual({ ok: true });
    const state = readCurrentState(root);
    expect([...state.comments.values()].map((c) => c.body)).toEqual(['From 0.1']);
  });

  it('transact on unconverted 0.1 leaves legacy files untouched, and convertLegacyHistory converts them alongside w-<code>.jsonl', () => {
    const root = paper();
    const w = old('single')(root, 1, ann);
    w.comment('From 0.1');
    const eventsPath = historyFile(root, 'events.jsonl');
    const rawBefore = fs.readFileSync(eventsPath);

    const op = makeOp(
      TEXT,
      'main.tex',
      TEXT.indexOf('lamp'),
      TEXT.indexOf('lamp') + 4,
      'lantern',
      'replace',
    );
    const prop = proposeRevisions(root, { kind: 'agent', name: 'helper' } as EventActor, {
      revisions: [{ explanation: 'Use lantern', sourceOps: [op] }],
    });

    // Low-level transact wrote only to w-<code>.jsonl and left 0.1 events.jsonl intact.
    expect(hasLegacy01History(root)).toBe(true);
    expect(fs.readFileSync(eventsPath)).toEqual(rawBefore);
    const midLog = readEvents(root);
    expect(midLog.files.some((f) => /^users\/w-[a-z0-9]+\.jsonl$/.test(f.name))).toBe(true);
    expect(midLog.files.some((f) => /^users\/legacy-/.test(f.name))).toBe(false);
    const preState = stateSnapshot(readEvents(root, { isForAll: true }).events);

    // Explicit conversion afterwards cleanly converts legacy files alongside w-<code>.jsonl.
    const conv = convertLegacyHistory(root);
    expect(conv.converted).toBe(true);
    expect(conv.chainValid).toBe(true);
    expect(hasLegacy01History(root)).toBe(false);

    const postLog = readEvents(root);
    expect(verifyChain(postLog)).toEqual({ ok: true });
    expect(stateSnapshot(postLog.events)).toEqual(preState);
    expect(missingParts(postLog.files)).toEqual([]);
    expect(historyProblemIn(postLog)).toBeUndefined();
    expect(checkHistory(root, postLog, { isPerPerson: true }).problems).toEqual([]);

    const accepted = acceptRevisions(root, ann, [prop.revisions[0]!.revisionId]);
    expect(accepted.acceptedRevisionIds).toHaveLength(1);
    expect(verifyChain(readEvents(root))).toEqual({ ok: true });
  });

  it('skips quietly corrupted 0.1 histories (deleted line or tampered JSON) without flattening missing-entry detection', () => {
    for (const mode of ['deleted-middle', 'tampered-json'] as const) {
      const root = paper();
      const w = old('single')(root, 1, ann);
      w.comment('First');
      w.comment('Middle');
      w.comment('Last');
      const eventsPath = historyFile(root, 'events.jsonl');
      const lines = fs.readFileSync(eventsPath, 'utf8').trimEnd().split('\n');
      if (mode === 'deleted-middle') {
        fs.writeFileSync(eventsPath, `${[lines[0]!, lines[2]!].join('\n')}\n`);
      } else {
        const entry = JSON.parse(lines[1]!) as PalimtexEvent;
        entry.payload = { ...entry.payload, tampered: true };
        lines[1] = JSON.stringify(entry);
        fs.writeFileSync(eventsPath, `${lines.join('\n')}\n`);
      }
      const rawCorrupted = fs.readFileSync(eventsPath);
      const beforeFiles = listFiles(path.join(root, 'palimtex'));

      for (const dryRun of [true, false]) {
        const res = convertLegacyHistory(root, { dryRun });
        expect(res.converted).toBe(false);
        expect(res.dryRun).toBe(dryRun);
        expect(res.chainValid).toBe(false);
        expect(res.eventCount).toBe(0);
        expect(res.legacyFiles).toEqual(['events.jsonl']);
        expect(res.uncertain).toHaveLength(1);
        expect(res.uncertain[0]).toMatchObject({
          kind: 'damaged',
          file: 'events.jsonl',
        });
        expect(res.uncertain[0]!.message).toContain('untouched');
      }

      expect(hasLegacy01History(root)).toBe(true);
      expect(fs.readFileSync(eventsPath)).toEqual(rawCorrupted);
      expect(listFiles(path.join(root, 'palimtex'))).toEqual(beforeFiles);
      expect(readLegacyConversionNotice(root)).toBeUndefined();
      expect(historyProblemIn(readEvents(root))).toBe(
        mode === 'deleted-middle' ? 'missing' : 'damaged',
      );
    }
  });

  it('isAll02 fast path behaves identically to full resolution', () => {
    const root = paper();
    const w = old('per-user')(root, 1, ann);
    const c = w.comment('Check');
    w.reply(c, 'Done');
    const preState = stateSnapshot(readEvents(root, { isForAll: true }).events);
    convertLegacyHistory(root);

    const fast = readEvents(root);
    expect(fast.twice.size).toBe(0);
    expect(fast.events).toHaveLength(2);
    expect(stateSnapshot(fast.events)).toEqual(preState);
  });

  it('leaves old 0.1 files untouched if verification fails before removal', () => {
    const root = paper();
    old('single')(root, 1, ann).comment('Keep me safe');
    const eventsPath = historyFile(root, 'events.jsonl');
    const rawBefore = fs.readFileSync(eventsPath);

    expect(() =>
      convertLegacyHistory(root, {
        __failVerifyForTest: true,
      }),
    ).toThrow(/verification/i);

    expect(hasLegacy01History(root)).toBe(true);
    expect(fs.readFileSync(eventsPath)).toEqual(rawBefore);
    const usersDir = path.join(root, 'palimtex', 'history', 'users');
    const legacyFiles = fs.existsSync(usersDir)
      ? fs.readdirSync(usersDir).filter((n) => n.startsWith('legacy-'))
      : [];
    expect(legacyFiles).toEqual([]);
  });
});
