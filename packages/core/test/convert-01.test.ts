import * as fs from 'node:fs';
import fsModule from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type EventActor,
  HistoryReader,
  MACHINE_DIR_ENV,
  type PalimtexEvent,
  acceptRevisions,
  cleanupPdfArchive,
  convertLegacyHistory,
  createComment,
  hasLegacy01History,
  hasLostLines,
  historyProblemIn,
  initProject,
  markLegacyConversionNoticeSeen,
  missingParts,
  planPdfArchiveCleanup,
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
  readableCopyOf,
  shown,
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

const backupsOf = (root: string) => path.join(root, 'palimtex', 'state', 'history-0.1-backup');
const namesInHistory = (root: string) => listFiles(path.join(root, 'palimtex', 'history'));

/** What of a paper's history lies on disk, every byte of it. */
const historyOnDisk = (root: string): Map<string, string> =>
  new Map(
    namesInHistory(root).map((name) => [name, fs.readFileSync(historyFile(root, name), 'utf8')]),
  );

const copyOf = (root: string): string => {
  const copy = tempDirOnly();
  fs.cpSync(root, copy, { recursive: true });
  return copy;
};

/** Everything a history says, as both ways of reading give it. */
function bothReadings(root: string) {
  const [read, look] = [readEvents(root), new HistoryReader(root).now()];
  expect(look.events).toEqual(read.events);
  return stateSnapshot(read.events);
}

/** Three people and a program, each with a file and its readable copy, or all in one file. */
function legacyPaper(mode: HistoryMode): string {
  const root = paper();
  const write = old(mode);
  const cara = person('Cara');
  const first = write(root, 1, ann).comment('Is the lamp lit?');
  const second = write(root, 2, ben).comment('Which night?');
  write(root, 3, cara).comment('A third one.');
  write(root, 4, ben).reply(first, 'It is.');
  write(root, 5, { kind: 'agent', name: 'helper' }).suggestion([second], 'Every night');
  write(root, 6, ann).resolve(first);
  write(root, 7, cara).reply(second, 'All of them.');
  write(root, 8, ann).reopen(first);
  vi.useRealTimers();
  return root;
}

/** What a cleanup says that is missing from the history of a paper with a file for each person. */
const noteOf = (root: string) => {
  const { problems } = checkHistory(root, readEvents(root), { isPerPerson: true });
  const { note, notChecked } = planPdfArchiveCleanup(root);
  return { problems, note, notChecked };
};
const NOTHING = { problems: [], note: undefined, notChecked: undefined };

describe('KF-D197 a paper of 0.1 with a file for each person', () => {
  it('v1: converted, no part of it is said to be missing; the readable copies are backed up and go', () => {
    const root = legacyPaper('per-user');
    const before = historyOnDisk(root);
    expect([...before.keys()].filter((name) => name.endsWith('.diff.md'))).toHaveLength(4);
    expect(noteOf(root)).toEqual(NOTHING);
    // A cleanup notes how far each file was, and does not miss those that were converted.
    expect(cleanupPdfArchive(root, ann)).not.toHaveProperty('notChecked');

    const { backupDir, legacyFiles } = convertLegacyHistory(root);
    expect(noteOf(root)).toEqual(NOTHING);
    expect(cleanupPdfArchive(root, ann)).not.toHaveProperty('notChecked');
    // Only the histories themselves are named, as before.
    expect(legacyFiles).toEqual([...before.keys()].filter((name) => name.endsWith('.jsonl')));
    const backup = path.join(root, ...backupDir!.split('/'));
    expect(listFiles(backup)).toEqual([...before.keys()]);
    for (const [name, text] of before) {
      expect(fs.readFileSync(path.join(backup, name), 'utf8')).toBe(text);
    }
    expect(namesInHistory(root)).toEqual([
      expect.stringMatching(/^users\/legacy-[0-9a-f]{8}\.jsonl$/),
    ]);
  });

  it('v2: converted before, with the readable copies left behind: nothing is said either', () => {
    const root = legacyPaper('per-user');
    const before = historyOnDisk(root);
    convertLegacyHistory(root);
    for (const [name, text] of before) {
      if (name.endsWith('.diff.md')) fs.writeFileSync(historyFile(root, name), text);
    }
    expect(noteOf(root)).toEqual(NOTHING);
    // Written in since, too.
    createComment(root, ann, {
      body: 'From 0.2.',
      anchor: { relPath: 'main.tex', from: 40, to: 50 },
    });
    expect(noteOf(root)).toEqual(NOTHING);
  });

  it.each(['before', 'after'] as const)(
    'v3: a person’s file that is really away is told of, gone %s the conversion',
    (when) => {
      const root = legacyPaper('per-user');
      const bens = historyFile(root, 'users/human-ben.jsonl');
      const copy = readableCopyOf(bens);
      const isMissing = { path: 'users/human-ben.jsonl', why: "a person's part is missing" };
      if (when === 'before') {
        fs.rmSync(bens);
        expect(noteOf(root).problems).toContainEqual(isMissing);
        convertLegacyHistory(root);
        expect(fs.existsSync(copy)).toBe(true);
      } else {
        // Written on with 0.1 at his computer: here is only the readable copy of it.
        convertLegacyHistory(root);
        const other = legacyPaper('per-user');
        old('per-user')(other, 9, ben).comment('One more, not here.');
        fs.copyFileSync(readableCopyOf(historyFile(other, 'users/human-ben.jsonl')), copy);
      }
      const { problems, note } = noteOf(root);
      expect(problems).toContainEqual(isMissing);
      expect(note).toContain("a person's part is missing");
    },
  );
});

const CHANGING = [
  ...(['renameSync', 'rmSync', 'unlinkSync', 'writeFileSync', 'mkdirSync', 'openSync'] as const),
  ...(['copyFileSync', 'writeSync', 'fsyncSync', 'linkSync'] as const),
];

/**
 * Does `act` up to its nth step that changes a file. `stopped`: nothing changes from there on, as
 * when the program is killed; `failed`: that step fails, as on a full disk. False: it has fewer.
 */
function upToStep(step: number, how: 'stopped' | 'failed', act: () => void): boolean {
  let steps = 0;
  const spies = CHANGING.map((name) => {
    const real = fsModule[name] as (...args: unknown[]) => unknown;
    return vi.spyOn(fsModule, name).mockImplementation(((...args: unknown[]) => {
      if (name === 'openSync' && !/[wa]/.test(String(args[1]))) return real(...args);
      steps += 1;
      if (how === 'stopped' ? steps >= step : steps === step) {
        throw Object.assign(new Error(`no space left, step ${step}`), { code: 'ENOSPC' });
      }
      return real(...args);
    }) as never);
  });
  syncBuiltinESMExports();
  try {
    act();
  } catch {
    // As it was left.
  } finally {
    for (const spy of spies) spy.mockRestore();
    syncBuiltinESMExports();
  }
  return steps >= step;
}

describe('KF-D197 a conversion that stops half way', () => {
  it.each(
    (['per-user', 'single'] as const).flatMap((mode) =>
      (['stopped', 'failed'] as const).map((how) => ({ mode, how })),
    ),
  )(
    'v4: $how at any step ($mode), the paper reads as before, and the next one ends as one that was not',
    ({ mode, how }) => {
      const first = legacyPaper(mode);
      const before = bothReadings(first);
      const lying = historyOnDisk(first);
      const whole = copyOf(first);
      const { convertedFile } = convertLegacyHistory(whole);
      const converted = historyOnDisk(whole);
      let step = 1;
      for (; ; step += 1) {
        const root = copyOf(first);
        const isCut = upToStep(step, how, () => convertLegacyHistory(root));
        // What a killed program leaves of its lock is taken over once it is seen to be gone.
        fs.rmSync(path.join(root, 'palimtex', 'state', 'events.lock'), { force: true });
        if (!isCut) break;
        expect(bothReadings(root), `step ${step}`).toEqual(before);

        convertLegacyHistory(root);
        expect(bothReadings(root), `step ${step}, then again`).toEqual(before);
        expect(historyOnDisk(root), `step ${step}, then again`).toEqual(converted);
        expect(noteOf(root), `step ${step}, then again`).toEqual(NOTHING);
        const backups = fs.readdirSync(backupsOf(root)).map((name) => {
          const dir = path.join(backupsOf(root), name);
          return listFiles(dir).filter(
            (file) => fs.readFileSync(path.join(dir, file), 'utf8') === lying.get(file),
          ).length;
        });
        expect(backups.filter((count) => count === lying.size)).toHaveLength(1);
        // The person is told once that it was done, and not that it was not.
        expect(readLegacyConversionNotice(root)).toMatchObject({ convertedFile, seen: false });
        expect(readLegacyConversionNotice(root)).not.toHaveProperty('failed');
        expect(convertLegacyHistory(root).converted).toBe(false);
      }
      // The backup, the converted file, the notice and each removal, each of several steps.
      expect(step).toBeGreaterThan(5 * lying.size);
    },
  );
});

describe('KF-D197 a file of 0.1 beside what was converted from it', () => {
  /** The first lines of a history file, as an older copy of it has them. */
  const firstLines = (text: string, count: number) =>
    `${text.split('\n').slice(0, count).join('\n')}\n`;

  it.each([
    { mode: 'single', name: 'events.jsonl', lines: 5, what: 'an older copy' },
    { mode: 'single', name: 'events.jsonl', lines: undefined, what: 'the same file' },
    { mode: 'per-user', name: 'users/human-ben.jsonl', lines: 1, what: 'an older copy' },
    { mode: 'per-user', name: 'users/human-ben.jsonl', lines: undefined, what: 'one of several' },
    { mode: 'per-user', name: 'users/human-ben (1).jsonl', lines: 1, what: 'a sync’s copy' },
  ] as const)(
    'v5: $what comes back ($name): each entry is read once, and it goes when converted again',
    ({ mode, name, lines }) => {
      const root = legacyPaper(mode);
      const text = fs.readFileSync(historyFile(root, name.replace(' (1)', '')), 'utf8');
      convertLegacyHistory(root);
      markLegacyConversionNoticeSeen(root);
      const converted = historyOnDisk(root);
      const before = bothReadings(root);
      const back = historyFile(root, name);
      fs.writeFileSync(back, lines ? firstLines(text, lines) : text);

      expect(bothReadings(root)).toEqual(before);
      expect(verifyChain(readEvents(root))).toEqual({ ok: true });
      expect(historyProblemIn(readEvents(root))).toBeUndefined();
      expect(noteOf(root)).toEqual(NOTHING);
      expect(convertLegacyHistory(root, { dryRun: true })).toMatchObject({
        ...{ converted: true, legacyFiles: [name], eventCount: 0, chainValid: true },
      });

      const again = convertLegacyHistory(root);
      expect(again).toMatchObject({ converted: true, legacyFiles: [name], uncertain: [] });
      const kept = path.join(root, ...again.backupDir!.split('/'), name);
      expect(fs.readFileSync(kept, 'utf8')).toBe(lines ? firstLines(text, lines) : text);
      expect(historyOnDisk(root)).toEqual(converted);
      expect(bothReadings(root)).toEqual(before);
      // There is nothing new to tell of.
      expect(readLegacyConversionNotice(root)?.seen).toBe(true);
    },
  );

  it.each([
    ['single', 'events.jsonl'],
    ['per-user', 'users/human-ben.jsonl'],
  ] as const)(
    'v5: an older copy comes back that ends in the middle of an entry (%s): nothing in it is new',
    (mode, name) => {
      const root = legacyPaper(mode);
      const text = fs.readFileSync(historyFile(root, name), 'utf8');
      convertLegacyHistory(root);
      const [converted, before] = [historyOnDisk(root), bothReadings(root)];
      const first = text.indexOf('\n') + 1;
      fs.writeFileSync(historyFile(root, name), text.slice(0, first + 300));
      expect(bothReadings(root)).toEqual(before);
      expect(historyProblemIn(readEvents(root))).toBe('arriving');
      expect(convertLegacyHistory(root)).toMatchObject({ eventCount: 0, uncertain: [] });
      expect(historyOnDisk(root)).toEqual(converted);
      expect(historyProblemIn(readEvents(root))).toBeUndefined();
    },
  );

  it.each(['single', 'per-user'] as const)(
    'v6: an older copy that 0.1 was used on elsewhere: what is new there is taken in, with its replies (%s)',
    (mode) => {
      const root = legacyPaper(mode);
      const other = copyOf(root);
      // Meanwhile here and there, with the same numbers, the one there first.
      const here = old(mode)(root, 30, ann).comment('Later, here.');
      old(mode)(root, 31, ben).reply(here, 'To the one here.');
      const there = old(mode)(other, 20, ann).comment('Sooner, there.');
      old(mode)(other, 21, ben).reply(there, 'To the one there.');
      old(mode)(other, 22, ann).resolve(there);
      expect(there).toBe(here);
      vi.useRealTimers();
      // Written with 0.2 before it was converted, on what is here.
      const suggested = proposeRevisions(root, { kind: 'agent', name: 'helper' } as EventActor, {
        revisions: [
          {
            explanation: 'On the one here',
            commentIds: [here],
            sourceOps: [
              makeOp(
                TEXT,
                'main.tex',
                TEXT.indexOf('lamp'),
                TEXT.indexOf('lamp') + 4,
                'light',
                'replace',
              ),
            ],
          },
        ],
      }).revisions[0]!.revisionId;
      convertLegacyHistory(root);
      const before = shown(readCurrentState(root));
      for (const [name, text] of historyOnDisk(other)) {
        if (name.endsWith('.jsonl')) fs.writeFileSync(historyFile(root, name), text);
      }

      const expected = {
        ...before.comments,
        'Sooner, there.': { status: 'resolved', replies: ['To the one there.'], suggestions: [] },
      };
      expect(before.comments['Later, here.']).toEqual({
        ...{ status: 'proposed', replies: ['To the one here.'], suggestions: ['On the one here'] },
      });
      const state = bothReadings(root);
      expect(shown(readCurrentState(root)).comments).toEqual(expected);
      // What is here keeps its number.
      expect(readCurrentState(root).comments.get(here)?.body).toBe('Later, here.');
      expect(readCurrentState(root).revisions.get(suggested)?.commentIds).toEqual([here]);

      expect(convertLegacyHistory(root)).toMatchObject({ converted: true, eventCount: 3 });
      expect(hasLegacy01History(root)).toBe(false);
      expect(bothReadings(root)).toEqual(state);
      expect(shown(readCurrentState(root)).comments).toEqual(expected);
      expect(noteOf(root)).toEqual(NOTHING);
      const lying = historyOnDisk(root);

      // And that one again.
      for (const [name, text] of historyOnDisk(other)) {
        if (name.endsWith('.jsonl')) fs.writeFileSync(historyFile(root, name), text);
      }
      expect(bothReadings(root)).toEqual(state);
      expect(convertLegacyHistory(root)).toMatchObject({ converted: true, eventCount: 0 });
      expect(historyOnDisk(root)).toEqual(lying);
    },
  );

  it('v5: two copies converted apart, one of them older, brought together: each entry is read once', () => {
    const root = legacyPaper('single');
    const other = copyOf(root);
    const text = fs.readFileSync(historyFile(other), 'utf8');
    fs.writeFileSync(historyFile(other), firstLines(text, 5));
    for (const each of [root, other]) convertLegacyHistory(each);
    const before = bothReadings(root);
    const [theirs, ...more] = [...historyOnDisk(other)];
    expect(more).toEqual([]);
    expect([...historyOnDisk(root).keys()]).not.toContain(theirs![0]);
    fs.writeFileSync(historyFile(root, theirs![0]), theirs![1]);
    expect(bothReadings(root)).toEqual(before);
    expect(historyProblemIn(readEvents(root))).toBeUndefined();
    expect(convertLegacyHistory(root).converted).toBe(false);
  });

  it('v7: an entry that is damaged in the converted file is read from the file of 0.1, and put back', () => {
    const root = legacyPaper('single');
    const text = fs.readFileSync(historyFile(root), 'utf8');
    const { convertedFile } = convertLegacyHistory(root);
    const converted = path.join(root, ...convertedFile!.split('/'));
    const whole = fs.readFileSync(converted, 'utf8');
    const before = shown(readCurrentState(root));
    damageLine(converted, 2, 'garbled');
    expect(Object.keys(shown(readCurrentState(root)).comments)).not.toContain('Which night?');
    fs.writeFileSync(historyFile(root), text);
    expect(shown(readCurrentState(root))).toEqual(before);
    convertLegacyHistory(root);
    expect(fs.readFileSync(converted, 'utf8')).toBe(whole);
    expect(historyProblemIn(readEvents(root))).toBeUndefined();
  });

  it.each(['cut', 'garbled'] as const)(
    'v8: a damaged line (%s) that was converted with the rest is there once, also with the old file back',
    (how) => {
      const root = legacyPaper('single');
      damageLine(historyFile(root), 2, how);
      const text = fs.readFileSync(historyFile(root), 'utf8');
      convertLegacyHistory(root);
      const converted = historyOnDisk(root);
      const before = bothReadings(root);
      fs.writeFileSync(historyFile(root), text);
      expect(bothReadings(root)).toEqual(before);
      convertLegacyHistory(root);
      expect(historyOnDisk(root)).toEqual(converted);
      // Damaged only in the copy that came back: the converted file has it whole.
      const other = legacyPaper('single');
      const wholeText = fs.readFileSync(historyFile(other), 'utf8');
      convertLegacyHistory(other);
      const [lying, reading] = [historyOnDisk(other), bothReadings(other)];
      fs.writeFileSync(historyFile(other), wholeText);
      damageLine(historyFile(other), 2, how);
      expect(bothReadings(other)).toEqual(reading);
      convertLegacyHistory(other);
      expect(historyOnDisk(other)).toEqual(lying);
    },
  );
});

describe('KF-D197 a conversion that fails', () => {
  it('v9: is backed up once for each state of the files, and noted once for the person', () => {
    const root = legacyPaper('per-user');
    const lying = historyOnDisk(root);
    const before = bothReadings(root);
    const fail = () =>
      expect(() => convertLegacyHistory(root, { __failVerifyForTest: true })).toThrow(/verif/);
    fail();
    const notice = readLegacyConversionNotice(root)!;
    expect(notice).toMatchObject({ failed: true, seen: false, convertedFile: '' });
    expect(historyOnDisk(root)).toEqual(lying);
    expect(bothReadings(root)).toEqual(before);
    fail();
    expect(fs.readdirSync(backupsOf(root))).toHaveLength(1);
    markLegacyConversionNoticeSeen(root);
    fail();
    expect(readLegacyConversionNotice(root)).toEqual({ ...notice, seen: true });
    // Something more was written with 0.1: that is another state, and nothing else is said.
    old('per-user')(root, 40, ann).comment('Since then.');
    vi.useRealTimers();
    fail();
    expect(fs.readdirSync(backupsOf(root))).toHaveLength(2);
    expect(readLegacyConversionNotice(root)).toEqual({ ...notice, seen: true });
    // Once it can be brought over, that is told.
    expect(convertLegacyHistory(root)).toMatchObject({ converted: true });
    expect(fs.readdirSync(backupsOf(root))).toHaveLength(2);
    const done = readLegacyConversionNotice(root)!;
    expect([done.failed, done.seen]).toEqual([undefined, false]);
  });
});
