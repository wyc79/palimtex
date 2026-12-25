import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  acquireViewerLease,
  addCheckpoint,
  captureSourceSnapshot,
  cleanupPdfArchive,
  createComment,
  deleteCheckpoint,
  initProject,
  listCheckpoints,
  listPdfBuilds,
  planPdfArchiveCleanup,
  planPdfArchiveCleanupAsync,
  proposeRevisions,
  publishPdfBuild,
  recordDailyTextVersions,
  setPdfBuildPinned,
  setProjectRoots,
  updatePdfArchiveSettings,
  type EventActor,
} from '@palimtex/core';
import { cleanUpArchiveAfterRender } from '../src/verify/index.js';
import { FILE_DAMAGE, FOLDER_DAMAGE, rewrite } from './support/damage.js';

/**
 * Random projects, each record they have damaged in every way, alone and in pairs: nothing that a
 * cleanup keeps in the undamaged copy may be removed. A larger run than the suite's:
 * `PALIMTEX_SWEEP=<projects>,<single cases>,<pairs>,<first> npx vitest run …/cleanup-sweep.test.ts`
 * (0 single cases: every one there is; first: the number of the first project, 1).
 */
const [PROJECTS, SINGLES, PAIRS, FIRST = 1] = (process.env.PALIMTEX_SWEEP ?? '8,24,12')
  .split(',')
  .map(Number);

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ROOTS = ['one.tex', 'two.tex'];
const SYSTEM: EventActor = { kind: 'system', name: 'sweep' };
const PEOPLE: EventActor[] = [
  { kind: 'human', name: 'reviewer' },
  { kind: 'human', name: 'ben' },
];

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-sweep-'));
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

/** Numbers that are the same each time for a seed. */
function numbers(seed: number) {
  let at = seed;
  const below = (limit: number) => {
    at = (Math.imul(at ^ (at >>> 15), 0x2c1b3c6d) + 0x9e3779b9) | 0;
    return ((at ^ (at >>> 13)) >>> 0) % limit;
  };
  return { below, one: <T>(items: readonly T[]): T => items[below(items.length)]! };
}

const store = (dir: string, ...rel: string[]) => path.join(dir, 'palimtex', ...rel);

let built = 0;
function makeProject(seed: number): string {
  const { below, one } = numbers(seed);
  const dir = path.join(base, `project-${seed}`);
  fs.mkdirSync(dir);
  const write = () =>
    fs.writeFileSync(path.join(dir, one(ROOTS)), `\\documentclass{article}\nText ${below(7)}.\n`);
  for (const name of ROOTS) fs.writeFileSync(path.join(dir, name), `${name}\n`);
  initProject(dir, { rootTex: ROOTS[0]!, historyMode: seed % 2 ? 'per-user' : 'single' });
  setProjectRoots(
    dir,
    ROOTS.map((name, i) => ({ path: name, role: i === 0 ? 'main' : 'supplement' })),
  );
  updatePdfArchiveSettings(dir, {
    recentBuilds: below(3),
    dailyCanonicalDays: 0,
    dailyTextVersionDays: one([0, 2, 5, 365, 365]),
  });
  let checkpoints = 0;
  const publish = () => {
    built += 1;
    const rootTex = one(ROOTS);
    const buildType = one(['canonical', 'canonical', 'proposed', 'redline'] as const);
    const parents =
      buildType === 'redline'
        ? [0, 1].map(() => {
            write();
            return captureSourceSnapshot(dir, { rootTex }).manifest.snapshotId;
          })
        : [];
    const snapshot = captureSourceSnapshot(dir, { rootTex });
    const pdfPath = path.join(dir, 'out.pdf');
    fs.writeFileSync(pdfPath, `%PDF-1.4\n${built}\n%%EOF\n`);
    // In some projects with a clock behind: entries in a history kept per person then fork.
    const at = new Date(Date.now() - (seed % 3 === 0 ? 5000 - built : 0)).toISOString();
    publishPdfBuild(dir, SYSTEM, {
      rootTex,
      buildType,
      compiledAt: at,
      publishedAt: at,
      sourceSnapshotId: snapshot.manifest.snapshotId,
      sourceStateHash: snapshot.inventory.sourceStateHash,
      ...(parents.length > 0
        ? { canonicalParentSnapshotId: parents[0], proposedParentSnapshotId: parents[1] }
        : {}),
      pdfPath,
    });
  };
  for (let step = 0; step < 14 + below(14); step += 1) {
    const builds = listPdfBuilds(dir).map((build) => build.buildId);
    const live = listCheckpoints(dir);
    const what = below(15);
    if (what < 4 || (what > 9 && builds.length === 0)) write();
    else if (what < 7) recordDailyTextVersions(dir, { now: new Date(Date.now() - below(8) * DAY) });
    else if (what < 9) publish();
    else if (what === 9) {
      checkpoints += 1;
      addCheckpoint(dir, one(PEOPLE), { name: `Checkpoint number ${checkpoints}` });
    } else if (what === 10) setPdfBuildPinned(dir, one(PEOPLE), one(builds), below(4) > 0);
    else if (what === 11) {
      acquireViewerLease(dir, one(builds), { ttlMs: below(3) === 0 ? 1 : 10 * HOUR });
    } else if (what === 12) {
      const anchor = { kind: 'pdf_only' as const };
      createComment(dir, one(PEOPLE), {
        body: 'See here.',
        anchor: { ...anchor, pdf: { page: 1, rects: [], buildId: one(builds) } },
      });
    } else if (what === 13) {
      if (below(2) && live.length > 0) deleteCheckpoint(dir, PEOPLE[0]!, one(live).checkpointId);
      else {
        const retained = { sourceOps: [], explanation: 'As it was.' };
        const revisions = [{ ...retained, retainedBuildIds: [one(builds)] }];
        proposeRevisions(dir, { kind: 'agent', name: 'helper' }, { revisions });
      }
    } else {
      cleanupPdfArchive(dir, SYSTEM, below(2) ? { forceBuildIds: [one(builds)] } : {});
    }
  }
  // Past the hour in which a stored file is left alone.
  const blobs = store(dir, 'snapshots', 'blobs');
  const old = new Date(Date.now() - 2 * HOUR);
  if (fs.existsSync(blobs)) {
    for (const name of fs.readdirSync(blobs)) fs.utimesSync(path.join(blobs, name), old, old);
  }
  return dir;
}

function entriesIn(dir: string, ...rel: string[]): string[] {
  const at = store(dir, ...rel);
  if (!fs.existsSync(at)) return [];
  return (fs.readdirSync(at, { recursive: true }) as string[])
    .map((name) => path.join('palimtex', ...rel, name))
    .sort();
}

/** Every version, stored file, day's record and PDF. */
const stored = (dir: string) =>
  [...entriesIn(dir, 'snapshots'), ...entriesIn(dir, 'build', 'archive')].filter(
    (file) => fs.statSync(path.join(dir, file)).isFile() && !path.basename(file).startsWith('.'),
  );

type Case = { name: string; damage: (dir: string) => () => void };

/** Everything that can be damaged about one project. */
function casesOf(dir: string): Case[] {
  const records = [
    'config.json',
    'snapshots',
    'build',
    ...['history', 'state', 'build/current', 'snapshots/daily', 'snapshots/blobs'],
  ].map((name) => path.join('palimtex', ...name.split('/')));
  for (const [folder, ...rest] of [['history'], ['state'], ['build', 'current']]) {
    records.push(...entriesIn(dir, folder!, ...rest));
  }
  records.push(
    ...entriesIn(dir, 'snapshots').filter((file) => !file.includes(`${path.sep}blobs${path.sep}`)),
    ...entriesIn(dir, 'build', 'archive').filter((file) => file.endsWith('.json')),
    path.join('palimtex', 'build', '.cleanup-memory'),
  );
  const cases = [...new Set(records)]
    .filter((record) => fs.existsSync(path.join(dir, record)) && !/\.lock$|tmp-/.test(record))
    .flatMap((record): Case[] => {
      const isFolder = fs.statSync(path.join(dir, record)).isDirectory();
      return Object.entries(isFolder ? FOLDER_DAMAGE : FILE_DAMAGE).map(([how, damage]) => ({
        name: `${record}: ${how}`,
        damage: (copy) => damage(path.join(copy, record)),
      }));
    });

  const change = (record: string, how: string, by: (data: Buffer) => Buffer): Case => ({
    name: `${record}: ${how}`,
    damage: (copy) => rewrite(path.join(copy, record), by),
  });
  for (const file of entriesIn(dir, 'history').filter((name) => name.endsWith('.jsonl'))) {
    const lines = fs.readFileSync(path.join(dir, file), 'utf8').trimEnd().split('\n');
    const only = (keep: (at: number) => boolean) => () =>
      Buffer.from(
        lines
          .filter((_, at) => keep(at))
          .map((line) => `${line}\n`)
          .join(''),
      );
    for (let entry = 0; entry < lines.length; entry += 1) {
      cases.push(
        change(
          file,
          `an older copy, ${entry} entries`,
          only((at) => at < entry),
        ),
        change(
          file,
          `without entry ${entry + 1}`,
          only((at) => at !== entry),
        ),
      );
    }
    cases.push(
      change(file, 'without its last line end', (data) => data.subarray(0, data.length - 1)),
      change(file, 'cut in its last entry', (data) => data.subarray(0, data.length - 9)),
    );
  }
  const config = path.join('palimtex', 'config.json');
  const settings = (by: (config: Record<string, unknown>) => unknown) => (data: Buffer) =>
    Buffer.from(JSON.stringify(by(JSON.parse(data.toString('utf8')) as Record<string, unknown>)));
  const rules = (by: (rules: Record<string, unknown>) => unknown) =>
    settings((all) => ({ ...all, retention: by(all.retention as Record<string, unknown>) }));
  cases.push(
    change(config, '{}', () => Buffer.from('{}')),
    change(
      config,
      'without the rules',
      rules(() => undefined),
    ),
    change(
      config,
      'a rule missing',
      rules((all) => ({ ...all, recentBuilds: undefined })),
    ),
    change(
      config,
      'days missing',
      rules((all) => ({ ...all, dailyTextVersionDays: undefined })),
    ),
    change(
      config,
      'rules of null',
      rules(() => ({ recentBuilds: null, dailyTextVersionDays: null })),
    ),
  );
  return cases;
}

const inspect = async (run: () => unknown): Promise<unknown> => {
  try {
    return JSON.parse(JSON.stringify(await run()));
  } catch (error) {
    return `failed: ${(error as NodeJS.ErrnoException).code ?? 'error'}`;
  }
};

describe('nothing kept is removed, whatever cannot be read (sweep)', () => {
  const seeds = Array.from({ length: PROJECTS! }, (_, i) => i + FIRST);
  it.each(seeds)(
    'random project %i',
    async (seed) => {
      const project = makeProject(seed);
      const copyOf = (name: string) => {
        const copy = path.join(base, `${name}-${seed}`);
        fs.cpSync(project, copy, { recursive: true, preserveTimestamps: true });
        return copy;
      };
      const healthy = copyOf('healthy');
      expect(cleanupPdfArchive(healthy, SYSTEM)).not.toHaveProperty('notChecked');
      const keep = stored(healthy);

      const all = casesOf(project);
      const { one, below } = numbers(seed * 7919);
      const singles = SINGLES === 0 ? all : Array.from({ length: SINGLES! }, () => one(all));
      const pairs = Array.from({ length: PAIRS! }, () => [one(all), one(all)]);
      const lost: string[] = [];
      for (const [at, chosen] of [...singles.map((single) => [single]), ...pairs].entries()) {
        const copy = copyOf(`case-${at}`);
        const undo: Array<() => void> = [];
        for (const { damage } of chosen) {
          try {
            undo.push(damage(copy));
          } catch {
            // The first one took it away, or its folder.
          }
        }
        const now = new Date().toISOString();
        const plan = await inspect(() => planPdfArchiveCleanup(copy, { now }));
        const planned = await inspect(() =>
          planPdfArchiveCleanupAsync(copy, { now, stallMs: 10_000 }),
        );
        const name = chosen.map((item) => item.name).join(' + ');
        expect(planned, name).toEqual(plan);
        await inspect(() =>
          below(2) ? cleanUpArchiveAfterRender(copy, SYSTEM) : cleanupPdfArchive(copy, SYSTEM),
        );
        for (const back of undo.reverse()) back();
        const left = new Set(stored(copy));
        const gone = keep.filter((file) => !left.has(file));
        if (gone.length > 0) lost.push(`${name}: ${gone.join(', ')}`);
        fs.rmSync(copy, { recursive: true, force: true });
      }
      sweep.projects += 1;
      sweep.singles += singles.length;
      sweep.pairs += pairs.length;
      sweep.lost += lost.length;
      expect(lost).toEqual([]);
      fs.rmSync(project, { recursive: true, force: true });
    },
    600_000,
  );

  const sweep = { projects: 0, singles: 0, pairs: 0, lost: 0 };
  afterAll(() => {
    if (process.env.PALIMTEX_SWEEP) console.log('sweep', JSON.stringify(sweep));
  });
});
